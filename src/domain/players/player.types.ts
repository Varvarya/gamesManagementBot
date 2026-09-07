export type PlayerId = string;

export type Player = {
    id: PlayerId;

    telegramUserId?: number;

    displayName: string;
    telegramName?: string;
    username?: string;
    /** Available through the existing MTProto import; admin identification only. */
    phone?: string;

    aliases: string[];
    isConfirmed: boolean;
    isActive: boolean;
    source?: 'admin' | 'telegram' | 'csv_import' | 'telegram_guest' | 'migration';

    createdAt: string;
    updatedAt: string;
};
