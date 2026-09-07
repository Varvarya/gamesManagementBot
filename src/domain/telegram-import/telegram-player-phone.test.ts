import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PlayersRepository } from '../../storage/repositories/players.repository';
import { TelegramPlayerImportService } from './telegram-player-import.service';
import { TelegramSessionCipher } from './telegram-session-cipher';
import { TelegramImportSource } from './telegram-user-connection.types';
import { TelegramUserConnectionRepository } from '../../storage/repositories/telegram-user-connection.repository';

const source = (clubId: string): TelegramImportSource => ({ id: 'source-a', shortId: 'srcA', clubId, connectionId: 'connection-a', telegramChatId: '-1001', title: 'Club group', addedBy: 10, createdAt: new Date().toISOString() });


test('existing MTProto import preserves contact phones and refreshes linked players without renaming', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-phone-'));
    try {
        const players = new PlayersRepository(path.join(directory, 'players.json'));
        const manager = { scan: async () => ({ participants: [{ telegramUserId: 111, firstName: 'Олександр', phone: '380679999999' }], contacts: [{ userId: 111, firstName: 'Олександр', phone: '+380671111111' }], partial: false }) };
        const service = new TelegramPlayerImportService('club-a', players, manager, async () => {});
        const preview = await service.scan(source('club-a'), 10);
        assert.equal((await players.list()).length, 0);
        await service.commit(preview.id, 'club-a', 10);
        const stored = (await players.list())[0];
        assert.equal(stored.phone, '+380671111111');
        assert.equal(stored.telegramName, 'Олександр');
        await players.save({ ...stored, displayName: 'Олександр Іванов' });
        manager.scan = async () => ({ participants: [{ telegramUserId: 111, firstName: 'Олександр', phone: '380672222222' }], contacts: [], partial: false });
        const refresh = await service.scan(source('club-a'), 10);
        assert.equal(refresh.plan.updateCount, 1);
        await service.commit(refresh.id, 'club-a', 10);
        assert.equal((await players.findById(stored.id))?.phone, '380672222222');
        assert.equal((await players.findById(stored.id))?.displayName, 'Олександр Іванов');
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
