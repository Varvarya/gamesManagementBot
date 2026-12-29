import { PlayerService } from '../players/player.service';
import { TrainingService } from './training.service';
import { ParticipantMutation, TrainingParticipantsService } from './training-participants.service';
import { Training } from './training.types';
import { validateReservedPlaces } from './reserved-places';
import { RegistrationCommand } from './registration-command.parser';
import { logger } from '../../utils/logger';

type TelegramUserInput = { id: number; first_name?: string; username?: string };
export type RegistrationActionInput = {
    telegramUser: TelegramUserInput;
    chatId: number;
    replyToMessageId?: number;
    /** Training to which the replied-to registration command was applied, when that is known. */
    repliedCommandTrainingId?: string;
    places: number;
    playerName?: string;
    date?: string;
    startTime?: string;
};

export type ExecuteRegistrationCommandInput = Omit<RegistrationActionInput, 'places' | 'playerName'> & { command: RegistrationCommand };
export type RegistrationResolution =
    | { kind: 'ready'; training: Training }
    | { kind: 'select'; trainings: Training[] }
    | { kind: 'suspicious'; trainings: Training[]; suggestedTraining?: Training; reason: 'TIME_NEAR_MATCH' | 'MULTIPLE_NEAR_MATCHES' }
    | { kind: 'none'; reason: 'NO_APPLICABLE_TRAINING' | 'NO_OPEN_TRAINING' | 'NO_REMOVABLE_REGISTRATION' | 'TRAINING_NO_LONGER_OPEN'; guestNames?: string[] };

export class RegistrationService {
    constructor(
        private readonly players: PlayerService,
        private readonly trainings: TrainingService,
        private readonly participants: TrainingParticipantsService,
        private readonly timezone: () => Promise<string> = async () => 'Europe/Kyiv',
    ) {}

    async executeCommand(input: ExecuteRegistrationCommandInput): Promise<ParticipantMutation[]> {
        const resolution = await this.resolveCommand(input);
        if (resolution.kind === 'none') throw new Error(resolution.reason);
        if (resolution.kind === 'select' || resolution.kind === 'suspicious') throw new Error('TRAINING_SELECTION_REQUIRED');
        return this.executeCommandAgainstTraining(input, resolution.training.id);
    }

    async resolveCommand(input: ExecuteRegistrationCommandInput): Promise<RegistrationResolution> {
        if (input.replyToMessageId) {
            const announced = await this.trainings.findByMessageId(input.chatId, input.replyToMessageId);
            const trainingId = announced?.id ?? input.repliedCommandTrainingId;
            // The reply names its training. If that one is unavailable, never fall through to another.
            if (trainingId) {
                const replied = announced ?? await this.trainings.getRequired(trainingId).catch(() => undefined);
                if (!replied || !this.trainings.isRelevantOpen(replied, input.chatId)) return { kind: 'none', reason: 'TRAINING_NO_LONGER_OPEN' };
                if (this.rejectExplicitTimeMismatch(replied, input)) return { kind: 'none', reason: 'NO_APPLICABLE_TRAINING' };
                return { kind: 'ready', training: replied };
            }
        }
        const open = await this.trainings.listRelevantOpenByChatId(input.chatId);
        if (!open.length) return { kind: 'none', reason: 'NO_OPEN_TRAINING' };
        let candidates = open;
        if (input.command.operation === 'remove') {
            candidates = await this.filterRemovableCandidates(open, input);
            if (!candidates.length) {
                const guestNames = input.command.targetType === 'self' ? await this.ownedGuestNames(open, input.telegramUser.id) : [];
                return { kind: 'none', reason: 'NO_REMOVABLE_REGISTRATION', guestNames };
            }
        }
        const hint = input.command.trainingHint;
        if (candidates.length === 1 && !hasConflictingConcreteDate(candidates[0], hint)) {
            if (this.rejectExplicitTimeMismatch(candidates[0], input)) return { kind: 'none', reason: 'NO_APPLICABLE_TRAINING' };
            return { kind: 'ready', training: candidates[0] };
        }
        if (hint) {
            const timezone = await this.timezone();
            const hinted = candidates.filter((training) => matchesTrainingHint(training, hint, timezone));
            if (hinted.length === 1) return { kind: 'ready', training: hinted[0] };
            if (hinted.length > 1) candidates = hinted;
            else if (hint.time) for (const training of candidates) this.rejectExplicitTimeMismatch(training, input);
            if (hint.time || hint.date || hint.naturalDate) {
                return { kind: 'none', reason: 'NO_APPLICABLE_TRAINING' };
            }
        } else if (input.date || input.startTime) {
            candidates = candidates.filter((training) =>
                (!input.date || training.date === input.date) && (!input.startTime || training.startTime === input.startTime));
        }
        if (!candidates.length) return { kind: 'none', reason: input.command.operation === 'remove' ? 'NO_REMOVABLE_REGISTRATION' : 'NO_APPLICABLE_TRAINING' };
        if (candidates.length === 1) return { kind: 'ready', training: candidates[0] };
        return { kind: 'select', trainings: candidates };
    }

    async executeCommandAgainstTraining(input: ExecuteRegistrationCommandInput, trainingId: string): Promise<ParticipantMutation[]> {
        const training = await this.trainings.getRequired(trainingId);
        if (!this.trainings.isRelevantOpen(training, input.chatId)) throw new Error('TRAINING_NO_LONGER_OPEN');
        if (this.rejectExplicitTimeMismatch(training, input)) return [];
        const owner = input.telegramUser.id;
        const command = input.command;
        if (command.operation === 'add') {
            if (command.targetType === 'self') {
                const player = await this.players.findOrCreateByTelegramUser(input.telegramUser);
                return [await this.participants.addParticipant({
                    trainingId: training.id, playerId: player.id, displayName: player.displayName,
                    telegramUserId: player.telegramUserId, registeredByTelegramUserId: owner,
                    places: command.count, source: 'telegram_self',
                })];
            }
            const players = [];
            for (const name of command.targetNames) players.push(await this.players.resolveOrCreateTelegramGuest(name));
            const places = command.targetNames.length === 1 ? command.count : 1;
            return this.participants.addParticipants(players.map((player) => ({
                trainingId: training.id, playerId: player.id, displayName: player.displayName,
                telegramUserId: player.telegramUserId, registeredByTelegramUserId: owner,
                places, source: 'telegram_guest' as const,
            })));
        }

        if (command.targetType === 'self') {
            try {
                const player = await this.players.findByTelegramId(owner);
                if (!player) throw new Error('SELF_NOT_REGISTERED');
                return [await this.participants.removeOwnedSelf({ trainingId: training.id, playerId: player.id, registeredByTelegramUserId: owner, places: command.count })];
            } catch (error) {
                if (!(error instanceof Error) || error.message !== 'SELF_NOT_REGISTERED') throw error;
                const guestNames = await this.ownedGuestNames([training], owner);
                throw guestNames.length ? new Error(`SELF_NOT_REGISTERED:${guestNames.join(', ')}`) : error;
            }
        }
        const players = [];
        for (const name of command.targetNames) {
            const player = await this.players.resolveByStrongName(name);
            if (!player) throw new Error(`NAMED_NOT_OWNED:${name}`);
            players.push(player);
        }
        try {
            return await this.participants.removeOwnedNamed({
                trainingId: training.id, playerIds: players.map((player) => player.id),
                registeredByTelegramUserId: owner, placesPerEntry: command.targetNames.length > 1 ? 1 : command.count,
            });
        } catch (error) {
            if (error instanceof Error && error.message === 'NAMED_NOT_OWNED') {
                throw new Error(`NAMED_NOT_OWNED:${command.targetNames.join(', ')}`);
            }
            throw error;
        }
    }

    private rejectExplicitTimeMismatch(training: Training, input: ExecuteRegistrationCommandInput): boolean {
        const providedTime = explicitRegistrationTimeMismatch(training, input.command);
        if (!providedTime) return false;
        logger.info('registration.command_rejected', {
            trainingId: training.id,
            telegramUserId: input.telegramUser.id,
            requestedPlaces: input.command.count,
            providedTime,
            trainingStartTime: training.startTime,
            reason: 'explicit_time_mismatch',
        });
        return true;
    }

    /** Current names of the players this user registered by name, to suggest the "-1 Name" form. */
    private async ownedGuestNames(trainings: Training[], owner: number): Promise<string[]> {
        const names = new Set<string>();
        for (const entry of trainings.flatMap((training) => [...training.participants, ...training.waitlist])) {
            if (entry.source !== 'telegram_guest' || entry.registeredByTelegramUserId !== owner) continue;
            names.add(await this.players.getDisplayName(entry.playerId) ?? entry.displayName);
        }
        return [...names];
    }

    private async filterRemovableCandidates(candidates: Training[], input: ExecuteRegistrationCommandInput): Promise<Training[]> {
        const owner = input.telegramUser.id;
        if (input.command.targetType === 'self') {
            const player = await this.players.findByTelegramId(owner);
            if (!player) return [];
            return candidates.filter((training) => [...training.participants, ...training.waitlist]
                .some((entry) => (entry.source === 'telegram_self' || entry.source === 'telegram') && (entry.registeredByTelegramUserId === owner || (entry.registeredByTelegramUserId === undefined && entry.telegramUserId === owner)) && (entry.playerId === player.id || entry.telegramUserId === owner)));
        }
        const resolved: string[] = [];
        for (const name of input.command.targetNames) {
            const player = await this.players.resolveByStrongName(name);
            if (!player) return [];
            resolved.push(player.id);
        }
        return candidates.filter((training) => resolved.every((playerId) => [...training.participants, ...training.waitlist]
            .some((entry) => entry.playerId === playerId && entry.registeredByTelegramUserId === owner)));
    }

    async registerDetailed(input: RegistrationActionInput): Promise<ParticipantMutation> {
        validateReservedPlaces(input.places);
        const training = await this.resolveOpenTraining(input);
        const player = input.playerName
            ? await this.players.findOrCreateByName(input.playerName)
            : await this.players.findOrCreateByTelegramUser(input.telegramUser);
        return this.participants.addParticipant({
            trainingId: training.id,
            playerId: player.id,
            displayName: player.displayName,
            telegramUserId: player.telegramUserId,
            places: input.places,
            source: input.playerName ? 'telegram_guest' : 'telegram_self',
            registeredByTelegramUserId: input.telegramUser.id,
        });
    }

    async register(input: RegistrationActionInput): Promise<Training> {
        return (await this.registerDetailed(input)).training;
    }

    async unregisterDetailed(input: RegistrationActionInput): Promise<ParticipantMutation> {
        validateReservedPlaces(input.places);
        const training = await this.resolveOpenTraining(input);
        const player = input.playerName
            ? await this.players.findOrCreateByName(input.playerName)
            : await this.players.findOrCreateByTelegramUser(input.telegramUser);
        return this.participants.removeParticipant({ trainingId: training.id, playerId: player.id, requestedPlacesToRemove: input.places });
    }

    async unregister(input: RegistrationActionInput): Promise<Training> {
        return (await this.unregisterDetailed(input)).training;
    }

    private async resolveOpenTraining(input: Pick<RegistrationActionInput, 'chatId' | 'replyToMessageId' | 'date' | 'startTime'>): Promise<Training> {
        const training = await this.trainings.resolveTargetTraining(input);
        if (!training) throw new Error('Target training not found or is ambiguous');
        if (training.status !== 'open') throw new Error('Training is not open');
        return training;
    }
}

export function explicitRegistrationTimeMismatch(training: Training, command: RegistrationCommand): string | undefined {
    const providedTime = command.hasExplicitTime ? command.trainingHint?.time : undefined;
    if (!providedTime || normalizeClock(providedTime) === normalizeClock(training.startTime)) return undefined;
    return providedTime;
}

function normalizeClock(value: string): string {
    const match = value.match(/^(\d{1,2}):(\d{2})$/u);
    if (!match) return value;
    return `${String(Number(match[1])).padStart(2, '0')}:${match[2]}`;
}

function hasConflictingConcreteDate(training: Training, hint?: NonNullable<RegistrationCommand['trainingHint']>): boolean {
    if (!hint?.date) return false;
    if (/^\d{4}-/.test(hint.date)) return training.date !== hint.date;
    if (/^\d{2}\.\d{2}$/.test(hint.date)) {
        const [, month, day] = training.date.match(/^\d{4}-(\d{2})-(\d{2})$/) ?? [];
        return `${day}.${month}` !== hint.date;
    }
    return false;
}

function matchesTrainingHint(training: Training, hint: NonNullable<RegistrationCommand['trainingHint']>, timezone: string): boolean {
    if (hint.time && training.startTime !== hint.time) return false;
    if (hint.endTime && training.endTime !== hint.endTime) return false;
    if (hint.naturalDate) {
        if (training.date !== relativeDateInTimezone(new Date(), hint.naturalDate, timezone)) return false;
    }
    if (hint.date) {
        if (/^\d{4}-/.test(hint.date) && training.date !== hint.date) return false;
        if (/^\d{2}\.\d{2}$/.test(hint.date)) {
            const [, month, day] = training.date.match(/^\d{4}-(\d{2})-(\d{2})$/) ?? [];
            if (`${day}.${month}` !== hint.date) return false;
        }
    }
    return true;
}

function relativeDateInTimezone(value: Date, relative: 'today' | 'tomorrow', timezone: string): string {
    const parts = new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(value);
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
    const local = new Date(Date.UTC(Number(part('year')), Number(part('month')) - 1, Number(part('day'))));
    if (relative === 'tomorrow') local.setUTCDate(local.getUTCDate() + 1);
    return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, '0')}-${String(local.getUTCDate()).padStart(2, '0')}`;
}
