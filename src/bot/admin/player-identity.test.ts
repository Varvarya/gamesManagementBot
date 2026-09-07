import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from 'telegraf';
import { ServicesContext } from '../../app/services.context';
import { Player } from '../../domain/players/player.types';
import { PlayerService } from '../../domain/players/player.service';
import { TrainingPublisherService } from '../../domain/trainings/training-publisher.service';
import { AdminFlowService } from './flows/admin-flow.service';
import { PlayerFlowHandler } from './flows/player-flow.handler';
import { AdminPlayerHandler } from './handlers/admin-player.handler';
import { AdminCallbacks } from './callbacks/admin-callbacks';
import { renderPlayerIdentity } from './ui/admin-formatters';
import { createPlayerKeyboard } from './keyboards/player.keyboard';

const makePlayer = (telegramUserId: number, phone?: string): Player => ({
    id: `player_${telegramUserId}`, telegramUserId, phone, displayName: 'Олександр', telegramName: 'Олександр',
    aliases: [], isConfirmed: false, isActive: true, createdAt: '', updatedAt: '',
});

for (const phones of [true, false]) test(`same-name selection and edits remain distinct (phones: ${phones})`, async () => {
    const players = [makePlayer(111, phones ? '+380671111111' : undefined), makePlayer(222, phones ? '+380672222222' : undefined)];
    let output = '';
    const repository = { list: async () => players, listUnconfirmed: async () => players,
        findById: async (id: string) => players.find((player) => player.id === id),
        save: async (player: Player) => { players[players.findIndex((item) => item.id === player.id)] = player; return player; } };
    const adminFlow = new AdminFlowService();
    const ui = async (_ctx: Context, text: string) => { output = text; };
    const services = { repositories: { players: repository }, adminFlow,
        players: new PlayerService({ players: repository } as unknown as ServicesContext['repositories']),
        adminUi: { show: ui, replaceWithError: ui, replaceWithSuccess: ui } } as unknown as ServicesContext;
    const handler = new PlayerFlowHandler(services, { refreshMessagesForPlayer: async () => {} } as unknown as TrainingPublisherService);
    const ctx = { from: { id: 1 }, chat: { id: 1, type: 'private' } } as Context;
    await new AdminPlayerHandler(services).showUnconfirmed(ctx);
    assert.match(output, /1\. 👤 Олександр[\s\S]*Telegram ID: 111[\s\S]*2\. 👤 Олександр[\s\S]*Telegram ID: 222/);
    if (phones) { assert.match(output, /\+380 67 111 11 11/); assert.match(output, /\+380 67 222 22 22/); }
    for (const [index, id] of [111, 222].entries()) {
        adminFlow.start(1, 'waiting_player_selection', { playerResultIds: players.map((player) => player.id), playerSelectionAction: 'edit' });
        await handler.handleText(ctx, String(index + 1));
        assert.equal(adminFlow.getData(1).playerId, `player_${id}`);
        assert.match(output, new RegExp(`Telegram ID: ${id}`));
        await handler.handleText(ctx, index === 0 ? 'Андрій Коваль' : 'Ірина Мельник');
        assert.equal(players[index].displayName, index === 0 ? 'Андрій Коваль' : 'Ірина Мельник');
        if (index === 0) assert.equal(players[1].displayName, 'Олександр');
    }
    adminFlow.start(1, 'waiting_player_selection', { playerResultIds: ['missing', 'player_222'], playerSelectionAction: 'edit' });
    await handler.handleText(ctx, '9');
    assert.deepEqual(adminFlow.getData(1).playerResultIds, ['player_222']);
    await handler.handleText(ctx, '1');
    assert.equal(adminFlow.getData(1).playerId, 'player_222');
    await handler.handleCallback(ctx, `${AdminCallbacks.PlayerPrefix}player_111:rename`);
    assert.match(output, /Telegram ID: 111/);
});

test('identity combinations are clean and callbacks contain only stable identifiers', () => {
    for (const phone of [undefined, '+380671111111']) for (const username of [undefined, '', '@', '@alex']) {
        const player = { ...makePlayer(111, phone), username };
        const text = renderPlayerIdentity(player);
        assert.doesNotMatch(text, /undefined|null|@\s*$|\n\n/);
        assert.ok(!text.includes(player.id));
        if (username === '@alex') assert.match(text, /Telegram: @alex/);
        for (const row of createPlayerKeyboard(player).reply_markup.inline_keyboard) for (const button of row) {
            if (!('callback_data' in button)) continue;
            assert.ok(Buffer.byteLength(button.callback_data) <= 64);
            assert.doesNotMatch(button.callback_data, /Олександр|38067|alex/);
        }
    }
});
