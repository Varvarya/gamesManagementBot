import { createId } from '../../utils/ids';
import { nowIso } from '../../utils/date';
import { ParticipantEntry, ParticipantSource, Training } from './training.types';
import { TrainingService } from './training.service';
import { logger } from '../../utils/logger';
import { validateReservedPlaces } from './reserved-places';

type AddInput = {
    trainingId: string;
    playerId: string;
    displayName: string;
    telegramUserId?: number;
    places: number;
    source: ParticipantSource;
    registeredByTelegramUserId?: number;
    overrideState?: boolean;
};

export type ParticipantMutation = {
    training: Training;
    outcome: 'registered' | 'partially_waitlisted' | 'waitlisted' | 'decremented' | 'removed' | 'not_registered';
    promotedPlayerIds: string[];
};

export class TrainingParticipantsService {
    private readonly queues = new Map<string, Promise<void>>();

    constructor(private readonly trainings: TrainingService) {}

    async addParticipant(input: AddInput): Promise<ParticipantMutation> {
        return (await this.addParticipants([input]))[0];
    }

    async addParticipants(inputs: AddInput[]): Promise<ParticipantMutation[]> {
        if (!inputs.length) return [];
        const trainingId = inputs[0].trainingId;
        if (inputs.some((input) => input.trainingId !== trainingId)) throw new Error('Participants must belong to one training');
        for (const input of inputs) {
            this.validatePlaces(input.places);
            if (!input.displayName.trim()) throw new Error('Participant display name is required');
        }
        return this.serialize(trainingId, async () => {
            const training = await this.trainings.getRequired(trainingId);
            this.ensureTrainingIsOpen(training, inputs.some((input) => input.overrideState));
            const outcomes: ParticipantMutation[] = [];
            for (const input of inputs) {
                if (input.registeredByTelegramUserId === undefined && this.findParticipant(training, input.playerId)) {
                    throw new Error('Player is already registered');
                }
                const owned = this.ownedEntries(training, input.playerId, input.registeredByTelegramUserId);
                const counted = new Set(owned);
                if (input.source === 'telegram_self' && input.registeredByTelegramUserId !== undefined) {
                    for (const entry of this.ownedSelfEntries(training, input.playerId, input.registeredByTelegramUserId)) counted.add(entry);
                }
                if (countPlaces([...counted]) + input.places > 4) throw new Error('MAX_REGISTRATION_PLACES');

                // Settle the existing queue first, then let the new places join its end:
                // whatever is still free afterwards can only belong to this input.
                const promotedPlayerIds = this.promoteWaitlist(training);
                const activeBefore = this.countActivePlaces(training);
                this.enqueue(training, {
                    id: createId('participant'),
                    playerId: input.playerId,
                    displayName: input.displayName.trim(),
                    telegramUserId: input.telegramUserId,
                    registeredByTelegramUserId: input.registeredByTelegramUserId,
                    places: input.places,
                    source: owned[0]?.source ?? input.source,
                    status: 'waiting',
                    createdAt: nowIso(),
                    updatedAt: nowIso(),
                });
                this.promoteWaitlist(training);
                const activated = this.countActivePlaces(training) - activeBefore;
                outcomes.push({
                    training,
                    outcome: activated === input.places ? 'registered' : activated > 0 ? 'partially_waitlisted' : 'waitlisted',
                    promotedPlayerIds,
                });
            }
            const saved = await this.trainings.save(training);
            for (const input of inputs) logger.info('registration.added', { trainingId: saved.id, playerId: input.playerId, registeredByTelegramUserId: input.registeredByTelegramUserId, source: input.source });
            return outcomes.map((outcome) => ({ ...outcome, training: saved }));
        });
    }

    // Compatibility entry point used by the admin UI.
    async addOrUpdateParticipant(input: AddInput): Promise<Training> {
        return (await this.addParticipant(input)).training;
    }

    async removeParticipant(input: {
        trainingId: string;
        playerId: string;
        requestedPlacesToRemove: number;
        overrideState?: boolean;
    }): Promise<ParticipantMutation> {
        const requestedPlacesToRemove = input.requestedPlacesToRemove;
        this.validatePlaces(requestedPlacesToRemove);
        return this.serialize(input.trainingId, async () => {
            const training = await this.trainings.getRequired(input.trainingId);
            this.ensureTrainingIsOpen(training, input.overrideState);
            const entries = this.playerEntries(training, input.playerId);
            if (!entries.length) return { training, outcome: 'not_registered', promotedPlayerIds: [] };

            const remainingPlaces = countPlaces(entries) - this.takePlaces(training, entries, requestedPlacesToRemove);
            const outcome: ParticipantMutation['outcome'] = remainingPlaces > 0 ? 'decremented' : 'removed';
            const promotedPlayerIds = this.promoteWaitlist(training);
            const saved = await this.trainings.save(training);
            logger.info('registration.removed', { trainingId: saved.id, playerId: input.playerId, outcome, remainingPlaces, promotedPlayerIds });
            return {
                training: saved,
                outcome,
                promotedPlayerIds,
            };
        });
    }

    async removeOwnedSelf(input: { trainingId: string; playerId: string; registeredByTelegramUserId: number; places: number }): Promise<ParticipantMutation> {
        this.validatePlaces(input.places);
        return this.serialize(input.trainingId, async () => {
            const training = await this.trainings.getRequired(input.trainingId);
            this.ensureTrainingIsOpen(training);
            const owned = this.ownedSelfEntries(training, input.playerId, input.registeredByTelegramUserId);
            if (!owned.length) throw new Error('SELF_NOT_REGISTERED');

            // Cancelling queue reservations first is deterministic and avoids
            // promoting a place that the same owner immediately removes.
            const removedPlaces = this.takePlaces(training, owned, input.places);
            const promotedPlayerIds = this.promoteWaitlist(training);
            const saved = await this.trainings.save(training);
            const remainingPlaces = this.ownedSelfEntries(saved, input.playerId, input.registeredByTelegramUserId).reduce((sum, entry) => sum + entry.places, 0);
            const outcome: ParticipantMutation['outcome'] = remainingPlaces > 0 ? 'decremented' : 'removed';
            logger.info('registration.removed', { trainingId: saved.id, playerId: input.playerId, registeredByTelegramUserId: input.registeredByTelegramUserId, requestedPlaces: input.places, removedPlaces, remainingPlaces, outcome, promotedPlayerIds });
            return { training: saved, outcome, promotedPlayerIds };
        });
    }

    async removeOwnedNamed(input: { trainingId: string; playerIds: string[]; registeredByTelegramUserId: number; placesPerEntry: number }): Promise<ParticipantMutation[]> {
        return this.removeOwnedEntries(input.trainingId, input.playerIds.map((playerId) => ({ playerId, places: input.placesPerEntry })), input.registeredByTelegramUserId);
    }

    async removeParticipantPlaces(input: { trainingId: string; playerId: string; places: number }): Promise<Training> {
        this.validatePlaces(input.places);
        return (await this.removeParticipant({ ...input, requestedPlacesToRemove: input.places })).training;
    }

    async removeParticipantCompletely(input: { trainingId: string; playerId: string; overrideState?: boolean }): Promise<Training> {
        return this.serialize(input.trainingId, async () => {
            const training = await this.trainings.getRequired(input.trainingId);
            this.ensureTrainingIsOpen(training, input.overrideState);
            if (!this.findParticipant(training, input.playerId)) return training;
            training.participants = training.participants.filter((entry) => entry.playerId !== input.playerId);
            training.waitlist = training.waitlist.filter((entry) => entry.playerId !== input.playerId);
            this.promoteWaitlist(training);
            return this.trainings.save(training);
        });
    }

    /** Fills free places from the queue without any other change. */
    async promoteWaiting(trainingId: string): Promise<Training> {
        return this.serialize(trainingId, async () => {
            const training = await this.trainings.getRequired(trainingId);
            return this.promoteWaitlist(training).length ? this.trainings.save(training) : training;
        });
    }

    countActivePlaces(training: Training): number {
        return countPlaces(training.participants);
    }

    countFreePlaces(training: Training): number {
        return Math.max(training.placesLimit - this.countActivePlaces(training), 0);
    }

    private findParticipant(training: Training, playerId: string): ParticipantEntry | undefined {
        return [...training.participants, ...training.waitlist].find((entry) => entry.playerId === playerId);
    }

    /** Every part of a player's registrations in cancellation order: end of the queue first, active places last. */
    private playerEntries(training: Training, playerId: string): ParticipantEntry[] {
        return [...[...training.waitlist].reverse(), ...[...training.participants].reverse()].filter((entry) => entry.playerId === playerId);
    }

    private ownedEntries(training: Training, playerId: string, owner: number | undefined): ParticipantEntry[] {
        return this.playerEntries(training, playerId).filter((entry) => entry.registeredByTelegramUserId === owner);
    }

    /** Removes up to `places` from the given entries in order and drops the emptied ones. */
    private takePlaces(training: Training, entries: ParticipantEntry[], places: number): number {
        let remaining = places;
        const emptied = new Set<ParticipantEntry>();
        for (const entry of entries) {
            if (remaining === 0) break;
            const taken = Math.min(entry.places, remaining);
            remaining -= taken;
            if (taken === entry.places) emptied.add(entry);
            else {
                entry.places -= taken;
                entry.updatedAt = nowIso();
            }
        }
        training.participants = training.participants.filter((entry) => !emptied.has(entry));
        training.waitlist = training.waitlist.filter((entry) => !emptied.has(entry));
        return places - remaining;
    }

    private ownedSelfEntries(training: Training, playerId: string, owner: number): ParticipantEntry[] {
        const isOwnedSelf = (entry: ParticipantEntry) => (entry.source === 'telegram_self' || entry.source === 'telegram')
            && (entry.registeredByTelegramUserId === owner || (entry.registeredByTelegramUserId === undefined && entry.telegramUserId === owner))
            && (entry.playerId === playerId || entry.telegramUserId === owner);
        const newestFirst = (a: ParticipantEntry, b: ParticipantEntry) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
        return [...training.waitlist.filter(isOwnedSelf).sort(newestFirst), ...training.participants.filter(isOwnedSelf).sort(newestFirst)];
    }

    private async removeOwnedEntries(trainingId: string, targets: Array<{ playerId: string; places: number }>, owner: number): Promise<ParticipantMutation[]> {
        for (const target of targets) this.validatePlaces(target.places);
        return this.serialize(trainingId, async () => {
            const training = await this.trainings.getRequired(trainingId);
            this.ensureTrainingIsOpen(training);
            if (targets.some((target) => !this.ownedEntries(training, target.playerId, owner).length)) throw new Error('NAMED_NOT_OWNED');
            const outcomes = targets.map((target): ParticipantMutation['outcome'] => {
                this.takePlaces(training, this.ownedEntries(training, target.playerId, owner), target.places);
                return this.ownedEntries(training, target.playerId, owner).length ? 'decremented' : 'removed';
            });
            const promotedPlayerIds = this.promoteWaitlist(training);
            const saved = await this.trainings.save(training);
            return outcomes.map((outcome) => ({ training: saved, outcome, promotedPlayerIds }));
        });
    }

    /** New places always join the end of the queue, so they never overtake anybody already waiting. */
    private enqueue(training: Training, entry: ParticipantEntry): void {
        const last = training.waitlist.at(-1);
        if (last && isSameRegistration(last, entry)) {
            last.places += entry.places;
            last.updatedAt = entry.updatedAt;
        } else training.waitlist.push(entry);
    }

    /**
     * Fills free places strictly in queue order. An entry that does not fit is split:
     * the remainder keeps its id and queue position, the promoted part joins the
     * active entry of the same registration or becomes a new one.
     */
    private promoteWaitlist(training: Training): string[] {
        const promoted = new Set<string>();
        while (this.countFreePlaces(training) > 0 && training.waitlist.length > 0) {
            const next = training.waitlist[0];
            const places = Math.min(next.places, this.countFreePlaces(training));
            const whole = places === next.places;
            const updatedAt = nowIso();
            const active = training.participants.find((entry) => isSameRegistration(entry, next));
            if (active) {
                active.places += places;
                active.updatedAt = updatedAt;
            } else training.participants.push({ ...next, id: whole ? next.id : createId('participant'), places, status: 'active', updatedAt });
            if (whole) training.waitlist.shift();
            else {
                next.places -= places;
                next.updatedAt = updatedAt;
            }
            promoted.add(next.playerId);
        }
        return [...promoted];
    }

    private ensureTrainingIsOpen(training: Training, override = false): void {
        if (training.status === 'archived' || training.status === 'finished') {
            throw new Error('Archived training is read-only');
        }
        if (!override && training.status !== 'open') throw new Error('Training is not open');
    }

    private validatePlaces(places: number): void {
        validateReservedPlaces(places);
    }

    private async serialize<T>(trainingId: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.queues.get(trainingId) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => { release = resolve; });
        this.queues.set(trainingId, current);
        await previous;
        try {
            return await operation();
        } finally {
            release();
            if (this.queues.get(trainingId) === current) this.queues.delete(trainingId);
        }
    }
}

function countPlaces(entries: ParticipantEntry[]): number {
    return entries.reduce((sum, entry) => sum + entry.places, 0);
}

function isSameRegistration(a: ParticipantEntry, b: ParticipantEntry): boolean {
    return a.playerId === b.playerId && a.registeredByTelegramUserId === b.registeredByTelegramUserId && a.source === b.source;
}
