import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, beforeEach, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import mc from 'minecraft-protocol'
import mineflayer from 'mineflayer'
import itemLoader from 'prismarine-item'
import registryLoader from 'prismarine-registry'
import { loader as autoEat } from '../dist/index.js'

// One version per protocol change that affects using or moving items.
// Override with e.g. MC_VERSIONS=1.8.8,1.21.4, or MC_VERSIONS=all.
const DEFAULT_VERSIONS = ['1.8.8', '1.12.2', '1.16.5', '1.18.2', '1.20.4', '1.21.4', '1.21.11', '26.1']
const VERSIONS =
    process.env.MC_VERSIONS === 'all'
        ? mineflayer.testedVersions
        : process.env.MC_VERSIONS?.split(',') ?? DEFAULT_VERSIONS

const HELD_SLOT = 36
const INVENTORY_SLOT = 10
const OFFHAND_SLOT = 45
const EAT_MS = 50

/** A minimal server that follows the vanilla packet order when a player eats. */
class MockServer {
    responsive = true
    slots = {}
    carried = null
    held = 0

    constructor(version) {
        this.registry = registryLoader(version)
        this.Item = itemLoader(this.registry)
        this.server = mc.createServer({ 'online-mode': false, version, host: '127.0.0.1', port: 0 })
        this.server.on('playerJoin', (client) => this.join(client))
    }

    async listen() {
        await once(this.server, 'listening')
        return this.server.socketServer.address().port
    }

    join(client) {
        this.client = client
        const login = this.registry.supportFeature('usesLoginPacket')
            ? { ...this.registry.loginPacket, entityId: 0 }
            : {
                  entityId: 0,
                  levelType: 'default',
                  gameMode: 0,
                  dimension: 0,
                  difficulty: 0,
                  maxPlayers: 20,
                  reducedDebugInfo: false,
                  hashedSeed: [0, 0],
                  viewDistance: 10,
                  enableRespawnScreen: true
              }
        client.write('login', login)
        this.setHealth(20, 20)

        client.on('held_item_slot', ({ slotId }) => (this.held = slotId))
        client.on('use_item', ({ hand }) => this.use(hand === 1 || hand === 'off_hand' ? OFFHAND_SLOT : HELD_SLOT + this.held))
        client.on('block_place', ({ direction }) => {
            if (direction === -1) this.use(HELD_SLOT + this.held)
        })
        client.on('block_dig', ({ status }) => {
            if (status === 5) clearTimeout(this.eating)
        })
        client.on('window_click', (click) => {
            // Every click the tests cause is a plain left click.
            const inSlot = this.slots[click.slot] ?? null
            this.slots[click.slot] = this.carried
            this.carried = inSlot
            if (!this.registry.supportFeature('stateIdUsed')) {
                client.write('transaction', { windowId: 0, action: click.action, accepted: true })
            }
        })
    }

    use(slot) {
        clearTimeout(this.eating)
        const stack = this.slots[slot]
        if (!this.responsive || !stack || !(stack.name in this.registry.foodsByName)) return

        this.eating = setTimeout(() => {
            this.client.write('entity_status', { entityId: 0, entityStatus: 9 })
            this.setSlot(slot, stack.name, stack.count - 1)
            this.setHealth(20, 20)
        }, EAT_MS)
    }

    setHealth(health, food) {
        this.client.write('update_health', { health, food, foodSaturation: 0 })
    }

    setSlot(slot, name, count = 1) {
        this.slots[slot] = count > 0 ? { name, count } : null
        const item = count > 0 ? new this.Item(this.registry.itemsByName[name].id, count) : null
        this.client.write('set_slot', { windowId: 0, stateId: 0, slot, item: this.Item.toNotch(item) })
    }

    close() {
        clearTimeout(this.eating)
        this.server.close()
    }
}

for (const version of VERSIONS) {
    describe(`minecraft ${version}`, { timeout: 30_000 }, () => {
        let server
        let bot

        const fill = async (items) => {
            for (const slot of [HELD_SLOT, HELD_SLOT + 1, INVENTORY_SLOT, OFFHAND_SLOT]) {
                if (slot === OFFHAND_SLOT && version === '1.8.8') continue
                server.setSlot(slot, ...(items[slot] ?? ['bread', 0]))
            }
            const last = Object.entries(items)
            while (!last.every(([slot, [name]]) => bot.inventory.slots[slot]?.name === name)) await sleep(5)
            await sleep(20)
        }
        const listeners = () =>
            bot._client.listenerCount('entity_status') + bot.inventory.listenerCount('updateSlot')

        before(async () => {
            server = new MockServer(version)
            const port = await server.listen()
            bot = mineflayer.createBot({ host: '127.0.0.1', port, username: 'bot', version, physicsEnabled: false })
            await once(bot, 'spawn')
            bot.loadPlugin(autoEat)
        }, { timeout: 10_000 })

        beforeEach(() => {
            server.responsive = true
            bot.autoEat.removeAllListeners()
            bot.autoEat.setOpts({ eatingTimeout: 1000, strictErrors: true })
            bot.setQuickBarSlot(0)
        })

        after(() => {
            bot.end()
            server.close()
        })

        it('eats the held item', async () => {
            await fill({ [HELD_SLOT]: ['bread', 3] })
            const events = []
            bot.autoEat.on('eatStart', ({ food }) => events.push(`start ${food.name}`))
            bot.autoEat.on('eatFinish', ({ food }) => events.push(`finish ${food.name}`))

            await bot.autoEat.eat()
            assert.deepEqual(events, ['start bread', 'finish bread'])
            assert.equal(server.slots[HELD_SLOT].count, 2)
            assert.equal(bot.autoEat.isEating, false)
        })

        it('eats the last item of a stack', async () => {
            await fill({ [HELD_SLOT]: ['bread', 1] })
            await bot.autoEat.eat()
            assert.equal(server.slots[HELD_SLOT], null)
        })

        it('picks the best food and skips banned food', async () => {
            await fill({ [HELD_SLOT]: ['apple', 2], [HELD_SLOT + 1]: ['bread', 2], [INVENTORY_SLOT]: ['rotten_flesh', 2] })
            await bot.autoEat.eat({ equipOldItem: false })
            assert.equal(server.slots[HELD_SLOT + 1].count, 1)
        })

        it('ignores fish buckets', async (t) => {
            if (!server.registry.itemsByName.salmon_bucket) return t.skip('no fish buckets')
            await fill({ [HELD_SLOT]: ['salmon_bucket', 1] })
            await assert.rejects(bot.autoEat.eat(), /couldn't find a choice/)
        })

        it('equips food from the inventory', async () => {
            await fill({ [HELD_SLOT]: ['stick', 1], [INVENTORY_SLOT]: ['bread', 2] })
            await bot.autoEat.eat({ food: 'bread' })
            await sleep(100)
            assert.equal(bot.heldItem?.name, 'stick', 'the previous item is held again')
            const bread = Object.values(server.slots).find((item) => item?.name === 'bread')
            assert.equal(bread.count, 1)
        })

        it('eats from the offhand', { skip: version === '1.8.8' && 'no offhand' }, async () => {
            await fill({ [HELD_SLOT]: ['stick', 1], [OFFHAND_SLOT]: ['bread', 2] })
            await bot.autoEat.eat({ offhand: true })
            assert.equal(server.slots[OFFHAND_SLOT].count, 1)
        })

        it('eats the food given as a registry entry', async () => {
            await fill({ [HELD_SLOT]: ['cooked_beef', 2], [HELD_SLOT + 1]: ['apple', 2] })
            await bot.autoEat.eat({ food: bot.registry.foodsByName.apple, equipOldItem: false })
            assert.equal(server.slots[HELD_SLOT + 1].count, 1)
            assert.equal(server.slots[HELD_SLOT].count, 2)
        })

        for (const strictErrors of [true, false]) {
            it(`emits only eatFail for a failed meal (strictErrors: ${strictErrors})`, async (t) => {
                await fill({ [HELD_SLOT]: ['bread', 2] })
                t.mock.method(console, 'error', () => {})
                const events = []
                bot.autoEat.on('eatFail', () => events.push('fail'))
                bot.autoEat.on('eatFinish', () => events.push('finish'))
                bot.autoEat.setOpts({ eatingTimeout: 100, strictErrors })
                server.responsive = false

                const meal = bot.autoEat.eat()
                if (strictErrors) await assert.rejects(meal, /timed out/)
                else await meal
                assert.deepEqual(events, ['fail'])
            })
        }

        it('only eats always edible food with a full food bar', async () => {
            const started = []
            bot.autoEat.on('eatStart', ({ food }) => started.push(food.name))
            await fill({ [HELD_SLOT]: ['bread', 2] })
            const hurt = once(bot, 'health')
            server.setHealth(8, 20)
            await hurt

            bot.autoEat.enableAuto()
            bot.emit('physicsTick')
            await sleep(20)
            assert.deepEqual(started, [])

            await fill({ [HELD_SLOT]: ['golden_apple', 2] })
            const finished = once(bot.autoEat, 'eatFinish')
            bot.emit('physicsTick')
            await finished
            bot.autoEat.disableAuto()
            assert.deepEqual(started, ['golden_apple'])
        })

        it('rejects when there is no food', async () => {
            await fill({ [HELD_SLOT]: ['stick', 1] })
            await assert.rejects(bot.autoEat.eat(), /couldn't find a choice/)
            assert.equal(bot.autoEat.isEating, false)
        })

        it('recovers from a timeout without leaking listeners', async () => {
            await fill({ [HELD_SLOT]: ['bread', 2] })
            const count = listeners()
            bot.autoEat.setOpts({ eatingTimeout: 100 })
            server.responsive = false
            await assert.rejects(bot.autoEat.eat(), /timed out/)
            assert.equal(listeners(), count)

            server.responsive = true
            await bot.autoEat.eat()
            assert.equal(listeners(), count)
        })

        it('recovers from a failed equip', async (t) => {
            await fill({ [HELD_SLOT]: ['stick', 1], [HELD_SLOT + 1]: ['bread', 2] })
            const equip = t.mock.method(bot, 'equip', async () => {
                throw new Error('nope')
            })
            await assert.rejects(bot.autoEat.eat(), /Failed to equip/)
            assert.equal(bot.autoEat.isEating, false)

            equip.mock.restore()
            await bot.autoEat.eat()
        })

        it('can be canceled', async () => {
            await fill({ [HELD_SLOT]: ['bread', 2] })
            bot.autoEat.once('eatStart', () => setImmediate(() => bot.autoEat.cancelEat()))
            await assert.rejects(bot.autoEat.eat(), /manually canceled/)
            assert.equal(bot.autoEat.isEating, false)
        })

        it('eats automatically when hungry', async () => {
            await fill({ [HELD_SLOT]: ['bread', 2] })
            server.setHealth(20, 10)
            await once(bot, 'health')

            const finished = once(bot.autoEat, 'eatFinish')
            bot.autoEat.enableAuto()
            bot.emit('physicsTick')
            await finished
            bot.autoEat.disableAuto()
            assert.equal(server.slots[HELD_SLOT].count, 1)
        })
    })
}
