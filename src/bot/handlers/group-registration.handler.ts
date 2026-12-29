import { Context, Markup } from 'telegraf';

import { ServicesContext } from '../../app/services.context';
import { TrainingPublisherService } from '../../domain/trainings/training-publisher.service';
import { logger } from '../../utils/logger';
import { registrationCommandParser, RegistrationCommand, RegistrationCommandParseError } from '../../domain/trainings/registration-command.parser';
import { PendingRegistrationSelectionStore, REGISTRATION_SELECTION_CANCEL_PREFIX, REGISTRATION_SELECTION_PREFIX } from '../registration/pending-registration-selection.store';
import { RegistrationMessageCleanup } from '../registration/registration-message-cleanup';
import { assertCallbackDataValid } from '../callback-data';
import { Training } from '../../domain/trainings/training.types';
import { ProcessedRegistrationMessageStore } from '../../domain/trainings/processed-registration-message.store';
import { RegistrationResolution } from '../../domain/trainings/registration.service';
import { RegistrationReviewService, registrationReviewRecipients } from '../../domain/trainings/registration-review.service';
import { TrainingRegistrationLock } from '../../domain/trainings/training-registration-lock';

export class GroupRegistrationHandler {
    private readonly handledUpdates =
        new Set<number>();

    constructor(
        private readonly services: ServicesContext,
        private readonly publisher: TrainingPublisherService,
        private readonly selections: PendingRegistrationSelectionStore = new PendingRegistrationSelectionStore(),
        private readonly cleanup: RegistrationMessageCleanup = new RegistrationMessageCleanup(),
        private readonly processed?: ProcessedRegistrationMessageStore,
        private readonly reviews?: RegistrationReviewService,
        private readonly registrationLock = new TrainingRegistrationLock(),
    ) {}

    async handle(
        ctx: Context,
    ): Promise<void> {
        const message = ctx.message ?? ctx.editedMessage;

        if (
            !message ||
            !('text' in message) ||
            !message.from ||
            message.chat.type === 'private'
        ) {
            return;
        }

        if (!registrationCommandParser.hasOperation(message.text)) {
            return;
        }

        const updateId =
            ctx.update.update_id;

        if (
            this.handledUpdates.has(
                updateId,
            )
        ) {
            return;
        }

        this.handledUpdates.add(
            updateId,
        );

        if (
            this.handledUpdates.size >
            10_000
        ) {
            this.handledUpdates.delete(
                this.handledUpdates
                    .values()
                    .next()
                    .value!,
            );
        }

        const replyToMessageId =
            'reply_to_message' in
            message &&
            message.reply_to_message
                ? message
                    .reply_to_message
                    .message_id
                : undefined;

        try {
            const command = registrationCommandParser.parse(message.text);
            if (!command) return;
            const input = {
                telegramUser: {
                id: message.from.id,
                first_name:
                message.from
                    .first_name,
                username:
                message.from
                    .username,
            },
                chatId: message.chat.id, replyToMessageId,
                repliedCommandTrainingId: replyToMessageId === undefined ? undefined : (await this.processed?.find(message.chat.id, replyToMessageId))?.trainingId,
                date: command.date, startTime: command.startTime, command,
            };
            const execute = async () => {
                const resolution = await this.services.registration.resolveCommand(input);
                if (resolution.kind === 'none') return { value: resolution };
                if (resolution.kind === 'suspicious') {
                    if (!this.reviews) throw new Error('REGISTRATION_REVIEW_UNAVAILABLE');
                    const settings = await this.services.repositories.settings.get();
                    await this.reviews.createOrGet({
                        clubId: this.services.repositories.clubId, sourceChatId: message.chat.id, sourceMessageId: message.message_id,
                        sourceText: message.text, telegramUser: input.telegramUser, parsedCommand: command,
                        candidateTrainingIds: resolution.trainings.map((item) => item.id), suggestedTrainingId: resolution.suggestedTraining?.id, reason: resolution.reason,
                    }, registrationReviewRecipients(settings.admins), resolution.trainings);
                    return { value: resolution, status: 'pending_ambiguity' as const };
                }
                if (resolution.kind === 'select') return { value: resolution, status: 'pending_ambiguity' as const };
                await this.registrationLock.run(resolution.training.id, () => this.services.registration.executeCommandAgainstTraining(input, resolution.training.id));
                return { value: resolution, trainingId: resolution.training.id };
            };
            const processed = this.processed
                ? await this.processed.processOnce<RegistrationResolution>(message.chat.id, message.message_id, execute)
                : { duplicate: false as const, value: (await execute()).value };
            if (processed.duplicate) return;
            const resolution = processed.value;
            if (resolution.kind === 'none') {
                // NO_REMOVABLE_REGISTRATION on a reply means it answered ordinary chat, not an announcement.
                const silent = resolution.reason !== 'NO_REMOVABLE_REGISTRATION' || replyToMessageId !== undefined;
                if (silent && !isExplicitRemoval(command, message.text)) {
                    logger.info('registration_command.ignored', { reason: resolution.reason.toLowerCase(), chatId: message.chat.id, telegramUserId: message.from.id, messageId: message.message_id });
                    return;
                }
                throw new Error(resolution.guestNames?.length ? `${resolution.reason}:${resolution.guestNames.join(', ')}` : resolution.reason);
            }
            if (resolution.kind === 'suspicious') return;
            if (resolution.kind === 'select') {
                await this.showTrainingSelector(ctx, input, resolution.trainings, message.message_id);
                return;
            }
            await this.publisher.refreshMessage(resolution.training.id);
        } catch (error) {
            const userFacing = this.isUserFacingError(error);
            logger[userFacing ? 'warn' : 'error'](
                userFacing ? 'registration.action_rejected' : 'registration.action_failed',
                {
                    chatId:
                    ctx.chat?.id,
                    updateId:
                    ctx.update
                        .update_id,
                    error,
                },
            );

            if (userFacing) await this.cleanup.sendTemporary(ctx, this.errorFeedback(error));
        }
    }

    async handleSelection(ctx: Context, callback: string): Promise<void> {
        if (!ctx.from || !ctx.callbackQuery || !('data' in ctx.callbackQuery)) return;
        const result = this.selections.get(callback);
        if (result.status !== 'active') {
            await ctx.answerCbQuery('⚠️ Цей вибір уже неактуальний. Надішліть команду ще раз.', { show_alert: true });
            return;
        }
        const pending = result.value;
        if (pending.telegramUser.id !== ctx.from.id) {
            await ctx.answerCbQuery('⚠️ Це меню належить іншому користувачу.', { show_alert: true });
            return;
        }
        if (ctx.chat?.id !== pending.chatId || pending.clubId !== this.services.repositories.clubId) {
            await ctx.answerCbQuery('⚠️ Цей вибір уже неактуальний. Надішліть команду ще раз.', { show_alert: true });
            return;
        }
        if (callback.startsWith(REGISTRATION_SELECTION_CANCEL_PREFIX)) {
            this.selections.complete(pending.requestId);
            await this.cleanup.deletePrompt(ctx, pending.clubId, pending.chatId, pending.telegramUser.id);
            await ctx.answerCbQuery('Вибір скасовано.');
            return;
        }
        try {
            const input = { telegramUser: pending.telegramUser, chatId: pending.chatId, command: pending.command };
            const results = await this.registrationLock.run(pending.trainingId, () => this.services.registration.executeCommandAgainstTraining(input, pending.trainingId));
            const training = results[0]?.training;
            if (training && pending.sourceMessageId !== undefined) await this.rememberSelection(pending.chatId, pending.sourceMessageId, training.id);
            if (training) await this.publisher.refreshMessage(training.id);
            this.selections.complete(pending.requestId);
            await ctx.answerCbQuery();
            await this.cleanup.deletePrompt(ctx, pending.clubId, pending.chatId, pending.telegramUser.id);
        } catch (error) {
            this.selections.complete(pending.requestId);
            await this.cleanup.deletePrompt(ctx, pending.clubId, pending.chatId, pending.telegramUser.id);
            await ctx.answerCbQuery(this.errorFeedback(error), { show_alert: true });
        }
    }

    private async rememberSelection(chatId: number, messageId: number, trainingId: string): Promise<void> {
        try { await this.processed?.assignTraining(chatId, messageId, trainingId); }
        catch (error) { logger.warn('registration.selection_not_recorded', { chatId, messageId, trainingId, error }); }
    }

    private async showTrainingSelector(
        ctx: Context,
        input: { telegramUser: { id: number; first_name?: string; username?: string }; chatId: number; command: RegistrationCommand },
        trainings: Training[],
        sourceMessageId: number,
    ): Promise<void> {
        const pending = this.selections.create({
            clubId: this.services.repositories.clubId,
            chatId: input.chatId,
            sourceMessageId,
            telegramUser: input.telegramUser,
            command: input.command,
            candidateTrainingIds: trainings.map((training) => training.id),
        });
        const rows = trainings.map((training, index) => {
            const callback = assertCallbackDataValid(`${REGISTRATION_SELECTION_PREFIX}${pending[index].token}`);
            return [Markup.button.callback(this.trainingLabel(training, trainings), callback)];
        });
        const cancel = assertCallbackDataValid(`${REGISTRATION_SELECTION_CANCEL_PREFIX}${pending[0].token}`);
        rows.push([Markup.button.callback('❌ Скасувати', cancel)]);
        const message = await ctx.reply('🏸 Оберіть тренування:', Markup.inlineKeyboard(rows));
        await this.cleanup.trackPrompt(ctx, this.services.repositories.clubId, input.chatId, input.telegramUser.id, message.message_id);
    }

    private trainingLabel(training: Training, candidates: Training[]): string {
        const sameDate = candidates.every((item) => item.date === training.date);
        const date = training.date.match(/^\d{4}-(\d{2})-(\d{2})$/);
        const dateLabel = date ? `${date[2]}.${date[1]}` : training.date;
        return sameDate
            ? `${training.startTime}–${training.endTime}`
            : `${dateLabel} · ${training.startTime}–${training.endTime}`;
    }

    private errorFeedback(
        error: unknown,
    ): string {
        const message =
            error instanceof Error
                ? error.message
                : '';

        if (error instanceof RegistrationCommandParseError) return error.message;
        if (message.includes('MAX_REGISTRATION_PLACES')) return 'Максимум 4 місця на один запис.';
        const guests = message.match(/^(?:SELF_NOT_REGISTERED|NO_REMOVABLE_REGISTRATION):(.+)$/u)?.[1].split(', ');
        if (guests) return `Вашого власного запису немає. Щоб зняти доданого гравця, надішліть ${guests.map((name) => `«-1 ${name}»`).join(' або ')}.`;
        if (message.includes('SELF_NOT_REGISTERED')) return 'Ви не записані на це тренування.';
        if (message.includes('NAMED_NOT_OWNED')) {
            const name = message.split(':')[1];
            return name ? `Ви не додавали гравця «${name}» на це тренування.` : 'Ви не додавали цього гравця на тренування.';
        }
        if (message.includes('AMBIGUOUS_PLAYER_NAME')) return 'Знайдено кілька гравців із таким імʼям. Уточніть імʼя.';
        if (message.includes('NO_OPEN_TRAINING')) return 'Зараз немає відкритого запису на тренування.';
        if (message.includes('NO_REMOVABLE_REGISTRATION')) return 'Не знайдено вашого запису, який можна скасувати.';
        if (message.includes('TRAINING_NO_LONGER_OPEN')) return 'Це тренування вже недоступне для реєстрації.';

        if (
            message.includes(
                'not open',
            )
        ) {
            return '🔒 Реєстрацію на це тренування закрито.';
        }

        if (
            message.includes('NO_APPLICABLE_TRAINING') ||
            message.includes(
                'not found',
            ) ||
            message.includes(
                'ambiguous',
            )
        ) {
            return '❓ Тренування не знайдено. Відповідайте на оголошення або вкажіть час: +1 at HH:mm (за потреби +2 Імʼя at YYYY-MM-DD HH:mm).';
        }

        return 'Не вдалося змінити реєстрацію. Перевірте формат і спробуйте ще раз.';
    }

    private isUserFacingError(error: unknown): boolean {
        if (error instanceof RegistrationCommandParseError) return true;
        const message = error instanceof Error ? error.message : '';
        return ['MAX_REGISTRATION_PLACES', 'SELF_NOT_REGISTERED', 'NAMED_NOT_OWNED', 'AMBIGUOUS_PLAYER_NAME', 'NO_REMOVABLE_REGISTRATION', 'NO_APPLICABLE_TRAINING', 'NO_OPEN_TRAINING', 'TRAINING_NO_LONGER_OPEN', 'not open'].some((code) => message.includes(code));
    }

}

/** A cancellation the sender clearly meant, unlike chat text that merely contains a minus ("на вулиці -3 градуси"). */
function isExplicitRemoval(command: RegistrationCommand, text: string): boolean {
    return command.operation === 'remove'
        && (command.targetType === 'self' || /^-\s*\d/u.test(registrationCommandParser.normalize(text)));
}

export function parseRegistrationCommand(text: string): RegistrationCommand | undefined {
    return registrationCommandParser.parse(text);
}
