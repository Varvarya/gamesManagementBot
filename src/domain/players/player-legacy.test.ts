import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PlayersRepository } from '../../storage/repositories/players.repository';
import { PlayerImportService } from './player-import.service';
import { Player } from './player.types';
import { PlayerService } from './player.service';
import { RepositoriesContext } from '../../app/repositories.context';
import { TelegramPlayerImportService } from '../telegram-import/telegram-player-import.service';
import { renderPlayerIdentity } from '../../bot/admin/ui/admin-formatters';

const legacy = (id: string, telegramUserId?: number): Player => ({ id, displayName: 'Олександр Іванов', ...(telegramUserId !== undefined ? { telegramUserId } : {}),
    aliases: [], isConfirmed: false, isActive: true, source: 'csv_import', createdAt: '', updatedAt: '' });

async function harness(t: test.TestContext) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-players-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const players = new PlayersRepository(path.join(directory, 'players.json'));
    return { players, imports: new PlayerImportService('club', players, async () => {}) };
}

test('historical minimal CSV imports and renders without technical fields', async (t) => {
    const { players, imports } = await harness(t);
    await imports.commit(await imports.preview('displayName\nОлександр Іванов\n'));
    const player = (await players.list())[0];
    assert.equal(player.source, 'csv_import');
    assert.equal(player.telegramUserId, undefined);
    assert.equal(player.username, undefined);
    assert.equal(player.phone, undefined);
    assert.equal(renderPlayerIdentity(player), '👤 Олександр Іванов');
    assert.equal(renderPlayerIdentity({ ...player, telegramUserId: 123456789 }), '👤 Олександр Іванов\nTelegram ID: 123456789');
});

test('name-only matches never attach identity, even when only one legacy match exists', async (t) => {
    const { players, imports } = await harness(t);
    for (const existing of [[legacy('a')], [legacy('a'), legacy('b')]]) {
        await players.saveAll(existing);
        const plan = await imports.preview('displayName,telegramUserId,telegramUsername\nОлександр Іванов,111,alex\n');
        assert.equal(plan.canCommit, false);
        assert.equal(plan.operations.length, 0);
        await assert.rejects(() => imports.commit(plan), /IMPORT_PLAN_BLOCKED/);
        assert.deepEqual(await players.list(), existing);
    }
});

test('explicit linking preserves both same-name legacy IDs and blocks conflicting identities', async (t) => {
    const { players, imports } = await harness(t);
    await players.saveAll([legacy('a'), legacy('b')]);
    const csv = 'displayName,telegramUserId\nОлександр Іванов,111\n';
    await imports.commit(await imports.preview(csv, { rowResolutions: { 2: { kind: 'existing', playerId: 'b' } } }));
    assert.equal((await players.findById('a'))?.telegramUserId, undefined);
    assert.equal((await players.findById('b'))?.telegramUserId, 111);
    assert.deepEqual((await players.list()).map((player) => player.id), ['a', 'b']);
    const conflict = await imports.preview(csv, { rowResolutions: { 2: { kind: 'existing', playerId: 'a' } } });
    assert.equal(conflict.canCommit, false);
    const service = new PlayerService({ players } as RepositoriesContext);
    await assert.rejects(() => service.findOrCreateByName('Олександр Іванов'), /AMBIGUOUS_PLAYER_NAME/);
});

test('MTProto enriches only the existing Telegram relationship, preserving legacy names and IDs', async (t) => {
    const { players } = await harness(t);
    await players.saveAll([legacy('a'), legacy('b', 111)]);
    const service = new TelegramPlayerImportService('club', players, { scan: async () => ({
        participants: [{ telegramUserId: 111, firstName: 'Олександр', username: 'alex' }],
        contacts: [{ userId: 111, phone: '+380671234567' }], partial: false,
    }) }, async () => {});
    const preview = await service.scan({ id: 'source', shortId: 'src', clubId: 'club', connectionId: 'connection', telegramChatId: '-1001', title: 'Group', addedBy: 1, createdAt: '' }, 1);
    assert.equal((await players.findById('b'))?.phone, undefined, 'preview does not mutate legacy data');
    await service.commit(preview.id, 'club', 1);
    assert.deepEqual(await players.findById('a'), legacy('a'));
    const enriched = (await players.findById('b'))!;
    assert.equal(enriched.displayName, 'Олександр Іванов');
    assert.equal(enriched.id, 'b');
    assert.equal(renderPlayerIdentity(enriched), '👤 Олександр Іванов\n📱 +380 67 123 45 67\nTelegram: @alex\nTelegram ID: 111');
    assert.doesNotMatch(renderPlayerIdentity(enriched), /undefined|null|\n\n/);
});
