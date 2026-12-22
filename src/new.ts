import type { Item } from 'prismarine-item'
import type { Bot } from 'mineflayer'
import type { Food as MdFood } from 'minecraft-data'
import type { StrictEventEmitter } from 'strict-event-emitter-types'
import { EventEmitter } from 'events'

type FoodSelection = MdFood | Item | number | string
type FoodPriority = 'foodPoints' | 'saturation' | 'effectiveQuality' | 'saturationRatio'

export interface IEatUtilOpts {
    priority: FoodPriority
    minHunger: number
    minHealth: number
    bannedFood: string[]
    returnToLastItem: boolean
    offhand: boolean
    eatingTimeout: number
    strictErrors: boolean
}

export interface EatOpts {
    food?: FoodSelection
    offhand?: boolean
    equipOldItem?: boolean
    priority?: FoodPriority
}

export interface SanitizedEatOpts {
    food: Item
    offhand: boolean
    equipOldItem: boolean
}

const DefaultOpts: IEatUtilOpts = {
    eatingTimeout: 3000,
    minHealth: 14,
    minHunger: 15,
    returnToLastItem: true,
    offhand: false,
    priority: 'foodPoints',
    bannedFood: ['rotten_flesh', 'pufferfish', 'chorus_fruit', 'poisonous_potato', 'spider_eye'],
    strictErrors: true
}

/** Foods that can be eaten while the food bar is full. */
const AlwaysEdible = ['golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'suspicious_stew', 'honey_bottle']
const MaxFood = 20

export interface EatUtilEvents {
    eatStart: (opts: SanitizedEatOpts) => void
    eatFail: (error: Error) => void
    eatFinish: (opts: SanitizedEatOpts) => void
}

export class EatUtil extends (EventEmitter as {
    new (): StrictEventEmitter<EventEmitter, EatUtilEvents>
}) {
    public opts: IEatUtilOpts
    private _eating = false
    private _enabled = false
    private _rejectionBinding?: (error: Error) => void

    public get foods() {
        return this.bot.registry.foods
    }

    public get foodsArray() {
        return this.bot.registry.foodsArray
    }

    public get foodsByName() {
        return this.bot.registry.foodsByName
    }

    public get isEating() {
        return this._eating
    }

    public get enabled() {
        return this._enabled
    }

    constructor(private readonly bot: Bot, opts: Partial<IEatUtilOpts> = {}) {
        super()
        this.opts = Object.assign({}, DefaultOpts, opts) as IEatUtilOpts
    }

    public setOpts(opts: Partial<IEatUtilOpts>) {
        Object.assign(this.opts, opts)
    }

    public cancelEat() {
        if (this._rejectionBinding == null) return

        this._rejectionBinding(new Error('Eating manually canceled!'))
        this.bot.deactivateItem()
    }

    /**
     * Given a list of items, determine which food is optimal.
     * @param items
     * @returns Optimal item.
     */
    public findBestChoices(items: Item[], priority: FoodPriority): Item[] {
        return items
            .filter((i) => i.name in this.foodsByName)
            .filter((i) => {
                if (i.name === 'fish' && i.metadata === 3) return false // 1.8 fix
                if (i.name.endsWith('_bucket')) return false // 1.21.11+ data lists fish buckets as food
                return !this.opts.bannedFood.includes(i.name)
            })
            .sort((a, b) => this.foodsByName[b.name][priority] - this.foodsByName[a.name][priority])
    }

    /**
     * Handle different typings of a food selection.
     * Used in {@link sanitizeOpts}.
     * @param sel A variety of types that refer to a wanted food item.
     * @returns The wanted item in bot's inventory, or nothing.
     */
    private normalizeFoodChoice(sel?: FoodSelection): Item | undefined {
        if (sel == null) return undefined
        else if (typeof sel === 'string')
            return this.bot.util.inv.getAllItems().find((i) => i.name === sel)
        else if (typeof sel === 'number')
            return this.bot.util.inv.getAllItems().find((i) => i.type === sel)
        else if (typeof sel === 'object' && 'name' in sel && 'type' in sel) return sel as Item

        const fsel = sel as MdFood

        // match by name, as food ids are wrong in the data of some versions (e.g. 1.16.5, 1.21.4)
        return this.bot.util.inv.getAllItems().find((i) => i.name === fsel.name)
    }

    /**
     * Sanitize options provided to eat function,
     * normalizing them to plugin options.
     * @param opts
     * @returns {boolean} whether opts is correctly sanitized.
     */
    private sanitizeOpts(opts: EatOpts): opts is SanitizedEatOpts {
        opts.equipOldItem =
            opts.equipOldItem === undefined ? this.opts.returnToLastItem : opts.equipOldItem
        opts.offhand = opts.offhand === undefined ? this.opts.offhand : opts.offhand
        opts.priority = opts.priority === undefined ? this.opts.priority : opts.priority

        let choice = this.normalizeFoodChoice(opts.food)

        if (choice != null) opts.food = choice
        else {
            const allItems = this.bot.util.inv.getAllItems()
            const choices = this.findBestChoices(allItems, opts.priority)

            if (choices.length == 0) return false

            opts.food = choices[0]
        }

        return true
    }

    /**
     * Utility function to handle potential changes in inventory and eating status.
     * Immediately handles events on a subscriber basis instead of polling.
     * @param relevantItem
     * @param timeout
     * @returns
     */
    private buildEatingListener(relevantItem: Item, timeout: number) {
        return new Promise<void>((res, rej) => {
            const cleanup = () => {
                clearTimeout(timer)
                this.bot._client.off('entity_status', eatingListener)
                this.bot.inventory.off('updateSlot', itemListener)
            }

            const fail = (error: Error) => {
                cleanup()
                rej(error)
            }

            const eatingListener = (packet: any) => {
                if (packet.entityId === this.bot.entity.id && packet.entityStatus === 9) {
                    cleanup()
                    res()
                }
            }

            const itemListener = (slot: number, oldItem: Item | null, newItem: Item | null) => {
                if (oldItem?.slot === relevantItem.slot && newItem?.type !== relevantItem.type) {
                    fail(new Error(`Item switched early to: ${newItem?.name}!\nItem: ${newItem}`))
                }
            }

            const timer = setTimeout(() => {
                fail(new Error(`Eating timed out with a time of ${timeout} milliseconds!`))
            }, timeout)

            this.bot._client.on('entity_status', eatingListener)
            this.bot.inventory.on('updateSlot', itemListener)
            this._rejectionBinding = fail
        })
    }

    /**
     * Call this to eat an item.
     * @param opts
     */
    public async eat(opts: EatOpts = {}) {
        // if we are already eating, throw error.
        if (this._eating) throw new Error('Already eating!')

        this._eating = true

        // Sanitize options; if not valid, throw error.
        if (!this.sanitizeOpts(opts)) {
            this._eating = false
            throw new Error("No food specified and couldn't find a choice in inventory!")
        }

        // get current item in hand + wanted hand
        const currentItem = this.bot.util.inv.getHandWithItem(opts.offhand)
        const switchedItems = currentItem != opts.food
        const wantedHand = this.bot.util.inv.getHand(opts.offhand)

        // if not already holding item, equip item
        if (switchedItems) {
            const equipped = await this.bot.util.inv.customEquip(opts.food, wantedHand)

            // if fail to equip, throw error.
            if (!equipped) {
                this._eating = false
                throw new Error(`Failed to equip: ${opts.food.name}!\nItem: ${opts.food}`)
            }
        }

        // ! begin eating item

        // sanitize by deactivating beforehand
        this.bot.deactivateItem()

        // trigger use state based on hand
        this.bot.activateItem(opts.offhand)
        this.emit('eatStart', opts)

        let failure: Error | undefined

        // Wait for eating to finish, handle errors gracefully if there are, and perform cleanup.
        try {
            await this.buildEatingListener(opts.food, this.opts.eatingTimeout)
        } catch (error) {
            failure = error as Error
        }

        if (opts.equipOldItem && switchedItems && currentItem)
            this.bot.util.inv.customEquip(currentItem, wantedHand)

        delete this._rejectionBinding
        this._eating = false

        if (failure == null) {
            this.emit('eatFinish', opts)
            return
        }

        this.emit('eatFail', failure)
        if (this.opts.strictErrors) throw failure // expose error to outer environment
        else console.error(failure)
    }

    /**
     * With a full food bar the server refuses most foods, so trying to eat them would only time out.
     */
    private canEatNow() {
        if (this.bot.food < MaxFood) return true

        const [best] = this.findBestChoices(this.bot.util.inv.getAllItems(), this.opts.priority)
        return best != null && AlwaysEdible.includes(best.name)
    }

    private statusCheck = async () => {
        if (
            (this.bot.food < this.opts.minHunger || this.bot.health < this.opts.minHealth) &&
            !this._eating &&
            this.canEatNow()
        ) {
            try {
                await this.eat()
            } catch {}
        }
    }

    enableAuto() {
        if (this._enabled) return
        this._enabled = true
        this.bot.on('physicsTick', this.statusCheck)
    }

    disableAuto() {
        if (!this._enabled) return
        this._enabled = false
        this.bot.off('physicsTick', this.statusCheck)
    }
}
