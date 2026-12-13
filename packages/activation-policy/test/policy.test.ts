import { describe, expect, it } from 'vitest'
import { MAX_AGENT_CALL_HOPS } from '@agentconnect.md/protocol'
import {
  arbitrateSharedBot,
  automaticAgents,
  conversationAdmitsAgent,
  conversationPeers,
  hopTransition,
  isUsableSourceDepth,
  participantAgents,
  routeRules,
  type ActivationMessageFacts,
  type ActivationRule,
  type SharedBotAssignmentFacts,
  type SharedBotMessageFacts
} from '../src/index.js'

// The deep ladder behavior is pinned where it always was — the daemon's
// router suites (route-rules/router/telegram-threading, consuming this
// package through the routing-table adapter) and the cross-surface parity
// suite (evals/parity). These tests cover the package's own contract: the
// composed selectors and gates the daemon call sites now delegate to.

const msg = (over: Partial<ActivationMessageFacts> = {}): ActivationMessageFacts => ({
  platform: 'slack',
  channel: 'C1',
  text: 'hello',
  isDm: false,
  mentionedBots: [],
  sender: { isBot: false },
  ...over
})

const rule = (over: Partial<ActivationRule> = {}): ActivationRule => ({
  agentId: 'a1',
  integrationId: 'i1',
  botUserId: 'U1',
  scope: {},
  match: { kind: 'mention' },
  source: 'config',
  ...over
})

describe('routeRules (ladder smoke — deep coverage lives in the daemon suites)', () => {
  it('routes provider-owned conversations implicitly while preserving Off and other mentions', () => {
    expect(routeRules(msg({ conversationBotId: 'U1' }), [rule()], () => null)?.via).toBe('auto')
    expect(routeRules(msg({ conversationBotId: 'U1' }), [rule({ mutedChannels: ['C1'] })], () => null)).toBeNull()
    expect(routeRules(msg({ conversationBotId: 'U1', mentionedBots: ['U2'] }), [rule()], () => null)).toBeNull()
    expect(routeRules(msg({ conversationBotId: 'U1', sender: { isBot: true } }), [rule()], () => null)).toBeNull()
    expect(
      routeRules(msg({ conversationBotId: 'U1', thread: 'C1' }), [rule(), rule({ agentId: 'a2' })], () => 'a2')
    ).toMatchObject({ agentId: 'a2', via: 'thread' })
  })
  it('kind precedence: mention > dm > keyword > auto', () => {
    const rules = [
      rule({ agentId: 'auto', match: { kind: 'auto' } }),
      rule({ agentId: 'kw', match: { kind: 'keyword', value: 'deploy' } }),
      rule({ agentId: 'named', match: { kind: 'mention' }, botUserId: 'U9' })
    ]
    expect(routeRules(msg({ mentionedBots: ['U9'], text: 'deploy <@U9>' }), rules, () => null)).toMatchObject({
      agentId: 'named',
      via: 'mention'
    })
    expect(routeRules(msg({ text: 'please deploy now' }), rules, () => null)).toMatchObject({
      agentId: 'kw',
      via: 'keyword'
    })
    expect(routeRules(msg(), rules, () => null)).toMatchObject({ agentId: 'auto', via: 'auto' })
  })

  it('excludes a verified agent author from every rung', () => {
    const rules = [
      rule({ agentId: 'author', match: { kind: 'auto' } }),
      rule({ agentId: 'peer', match: { kind: 'auto' } })
    ]
    const routed = routeRules(msg({ sender: { isBot: true } }), rules, () => null, undefined, 'author')
    expect(routed).toMatchObject({ agentId: 'peer' })
  })

  it("another bot's unaddressed post reaches the auto rung and a thread's owner, and no other implicit rung", () => {
    const auto = rule({ agentId: 'a1', match: { kind: 'auto' } })
    const bot = { isBot: true, id: 'B1' }
    expect(routeRules(msg({ sender: bot }), [auto], () => null)).toMatchObject({ agentId: 'a1', via: 'auto' })
    expect(routeRules(msg({ sender: bot, thread: 'T1' }), [rule()], () => 'a1')).toMatchObject({ via: 'thread' })
    for (const match of [{ kind: 'dm' }, { kind: 'keyword', value: 'hello' }, { kind: 'decision' }] as const) {
      expect(routeRules(msg({ sender: bot, isDm: match.kind === 'dm' }), [rule({ match })], () => null)).toBeNull()
    }
    // A mention of someone else's bot still belongs to them.
    expect(routeRules(msg({ sender: bot, mentionedBots: ['U2'] }), [auto], () => null)).toBeNull()
  })

  it('admits bot senders only where the manifest routes them (Slack & Mattermost among chat mirrors)', () => {
    const mentionRule = rule({ agentId: 'a1', botUserId: 'UBOT', match: { kind: 'mention' } })
    const autoRule = rule({ agentId: 'a1', botUserId: 'UBOT', match: { kind: 'auto' } })
    for (const platform of ['slack', 'mattermost']) {
      expect(
        routeRules(msg({ platform, mentionedBots: ['UBOT'], sender: { isBot: true } }), [mentionRule], () => null)
      ).toMatchObject({ agentId: 'a1', via: 'mention' })
      expect(routeRules(msg({ platform, sender: { isBot: true } }), [autoRule], () => null)).toMatchObject({
        via: 'auto'
      })
    }
    for (const platform of ['telegram', 'discord', 'feishu', 'some-future-platform']) {
      expect(
        routeRules(msg({ platform, mentionedBots: ['UBOT'], sender: { isBot: true } }), [mentionRule], () => null)
      ).toBeNull()
      expect(routeRules(msg({ platform, sender: { isBot: true } }), [autoRule], () => null)).toBeNull()
    }
  })

  it('a blocked bot sender reaches no rung in its conversation, mention included', () => {
    const blockedBotSenders = [{ channel: 'C1', senders: ['B1'] }]
    const rules = [
      rule({ botUserId: 'UBOT', match: { kind: 'mention' }, blockedBotSenders }),
      rule({ match: { kind: 'auto' }, blockedBotSenders })
    ]
    const blocked = { isBot: true, id: 'B1' }
    expect(routeRules(msg({ sender: blocked }), rules, () => null)).toBeNull()
    expect(routeRules(msg({ sender: blocked, mentionedBots: ['UBOT'] }), rules, () => null)).toBeNull()
    expect(routeRules(msg({ sender: blocked, thread: 'T1' }), rules, () => 'a1')).toBeNull()
    expect(automaticAgents(msg({ sender: blocked }), rules)).toEqual([])
    // Another bot, another conversation, and a person with the same id are untouched.
    expect(routeRules(msg({ sender: { isBot: true, id: 'B2' } }), rules, () => null)).toMatchObject({ via: 'auto' })
    expect(routeRules(msg({ sender: blocked, channel: 'C2' }), rules, () => null)).toMatchObject({ via: 'auto' })
    expect(routeRules(msg({ sender: { isBot: false, id: 'B1' } }), rules, () => null)).toMatchObject({ via: 'auto' })
  })
})

describe('conversationAdmitsAgent (the Off/gated fence predicate)', () => {
  const rules = [
    rule({ agentId: 'a1', scope: { channel: 'C1' } }),
    rule({ agentId: 'a2', mutedChannels: ['C1'] }),
    rule({ agentId: 'a3', scope: { channel: 'C2' } })
  ]
  it('admits an agent whose rule covers the channel', () => {
    expect(conversationAdmitsAgent(rules, 'a1', 'C1')).toBe(true)
  })
  it('refuses a muted channel outright', () => {
    expect(conversationAdmitsAgent(rules, 'a2', 'C1')).toBe(false)
  })
  it('refuses a channel no rule covers, and an unknown agent', () => {
    expect(conversationAdmitsAgent(rules, 'a3', 'C1')).toBe(false)
    expect(conversationAdmitsAgent(rules, 'missing', 'C1')).toBe(false)
  })
})

describe('conversationAdmitsAgent with a topic carrying its own trigger', () => {
  // The shapes `placement.ts` really emits, which the rules above do not model: an ungated
  // integration reaches a topic through an UNSCOPED default, a gated one through the group's
  // channel-scoped grant. The difference decides whether a `mention` topic stays admitted.
  const override = [{ channel: 'C1', thread: 'T1' }]
  const ungated = (topicTrigger: 'off' | 'mention') => [
    rule({ agentId: 'a1', overriddenThreads: override }),
    ...(topicTrigger === 'off' ? [rule({ agentId: 'a1', mutedChannels: override, overriddenThreads: override })] : [])
  ]
  const gated = (topicTrigger: 'off' | 'mention' | 'any') => [
    rule({ agentId: 'a1', scope: { channel: 'C1' }, overriddenThreads: override }),
    ...(topicTrigger === 'off'
      ? []
      : [rule({ agentId: 'a1', scope: { channel: 'C1', thread: 'T1' }, overriddenThreads: override })])
  ]

  it('keeps a mention topic on an ungated integration admitted — it carries no rule of its own', () => {
    expect(conversationAdmitsAgent(ungated('mention'), 'a1', 'C1', 'T1')).toBe(true)
  })

  it('refuses an off topic on an ungated integration, whose mute is thread-shaped', () => {
    expect(conversationAdmitsAgent(ungated('off'), 'a1', 'C1', 'T1')).toBe(false)
  })

  // The fail-open this predicate had: `mutedChannelIds` returns [] when gated, so Off is the
  // absent thread-scoped rule — and the group's channel-scoped grant must NOT stand in for it.
  it('refuses an off topic on a gated integration, though the group’s own grant is present', () => {
    expect(conversationAdmitsAgent(gated('off'), 'a1', 'C1', 'T1')).toBe(false)
  })

  it('admits an enabled topic on a gated integration through its own thread-scoped grant', () => {
    expect(conversationAdmitsAgent(gated('mention'), 'a1', 'C1', 'T1')).toBe(true)
    expect(conversationAdmitsAgent(gated('any'), 'a1', 'C1', 'T1')).toBe(true)
  })

  it('keeps the group coordinate itself admitted — the override is a fact about the topic', () => {
    expect(conversationAdmitsAgent(gated('off'), 'a1', 'C1')).toBe(true)
    expect(conversationAdmitsAgent(ungated('off'), 'a1', 'C1')).toBe(true)
  })
})

describe('hop gates (§4.1)', () => {
  it('isUsableSourceDepth fails closed on missing / non-integer / negative depths', () => {
    expect(isUsableSourceDepth(undefined)).toBe(false)
    expect(isUsableSourceDepth(-1)).toBe(false)
    expect(isUsableSourceDepth(0.5)).toBe(false)
    expect(isUsableSourceDepth(0)).toBe(true)
    expect(isUsableSourceDepth(MAX_AGENT_CALL_HOPS)).toBe(true) // usable; the TRANSITION refuses it
  })

  it('hopTransition charges exactly +1 and refuses at the shared cap', () => {
    expect(hopTransition(0)).toEqual({ deliveryHopCount: 1 })
    expect(hopTransition(MAX_AGENT_CALL_HOPS - 2)).toEqual({ deliveryHopCount: MAX_AGENT_CALL_HOPS - 1 })
    expect(hopTransition(MAX_AGENT_CALL_HOPS - 1)).toEqual({
      deliveryHopCount: MAX_AGENT_CALL_HOPS,
      refusal: { reason: 'hop_limit', cap: MAX_AGENT_CALL_HOPS }
    })
  })
})

describe('conversationPeers (§2.3/§6 delivery selection)', () => {
  const rules = [
    rule({ agentId: 'p1' }),
    rule({ agentId: 'p2' }),
    rule({ agentId: 'named', botUserId: 'U9' }),
    rule({ agentId: 'auto', match: { kind: 'auto' } }),
    rule({ agentId: 'author', match: { kind: 'auto' } })
  ]

  it('unions participants, explicit joins, and channel-auto — in that insertion order', () => {
    const { peers, explicitlyMentioned } = conversationPeers(
      msg({ thread: 't1', mentionedBots: ['U9'] }),
      rules,
      ['p1', 'p2'],
      {}
    )
    expect(peers).toEqual(['p1', 'p2', 'named', 'auto', 'author'])
    expect([...explicitlyMentioned]).toEqual(['named'])
  })

  it('excludes the primary everywhere', () => {
    const { peers } = conversationPeers(msg({ thread: 't1', mentionedBots: ['U9'] }), rules, ['p1', 'p2'], {
      primaryAgentId: 'p1'
    })
    expect(peers).toEqual(['p2', 'named', 'auto', 'author'])
  })

  it('a verified agent call joins the exact resolved recipients and excludes the author absolutely', () => {
    const { peers, explicitlyMentioned } = conversationPeers(msg({ thread: 't1' }), rules, ['p1', 'author'], {
      verified: { authorAgentId: 'author', recipients: ['p2', 'author'] }
    })
    // p2 joined via the verified recipient set even with no provider mention;
    // the author never appears, not even via its own recipients entry.
    expect(peers).toEqual(['p1', 'p2', 'auto'])
    expect(explicitlyMentioned.has('p2')).toBe(true)
    expect(peers).not.toContain('author')
  })

  it('an unserved participant (no rule in scope) is not revived', () => {
    const { peers } = conversationPeers(
      msg({ channel: 'C1', thread: 't1' }),
      [rule({ agentId: 'p1' })],
      ['p1', 'ghost'],
      {}
    )
    expect(peers).toEqual(['p1'])
  })
})

describe('By decision candidates (decisions.md §7.1)', () => {
  const decision = rule({ agentId: 'gate', scope: { channel: 'C1' }, match: { kind: 'decision' }, source: 'cp' })

  it('is a candidate for a human unaddressed message', () => {
    expect(routeRules(msg(), [decision], () => null)).toMatchObject({ agentId: 'gate', via: 'decision' })
  })

  it('ranks after auto', () => {
    const auto = rule({ agentId: 'auto', scope: { channel: 'C1' }, match: { kind: 'auto' }, source: 'cp' })
    expect(routeRules(msg(), [decision, auto], () => null)).toMatchObject({ agentId: 'auto', via: 'auto' })
  })

  it('never matches a bot sender or a verified agent author', () => {
    expect(routeRules(msg({ sender: { isBot: true } }), [decision], () => null)).toBeNull()
    expect(routeRules(msg({ sender: { isBot: true } }), [decision], () => null, undefined, 'author')).toBeNull()
  })

  it('makes decision agents automatic peers for humans only', () => {
    expect(automaticAgents(msg(), [decision])).toEqual(['gate'])
    expect(automaticAgents(msg({ sender: { isBot: true } }), [decision])).toEqual([])
    expect(conversationPeers(msg(), [decision], [], { primaryAgentId: 'other' }).peers).toEqual(['gate'])
    const verified = { authorAgentId: 'author', recipients: [] }
    expect(conversationPeers(msg({ sender: { isBot: true } }), [decision], [], { verified }).peers).toEqual([])
  })

  it('covers its channel for command and collaboration admission', () => {
    expect(conversationAdmitsAgent([decision], 'gate', 'C1')).toBe(true)
  })
})

describe('arbitrateSharedBot decision ownership', () => {
  const target = { agentId: 'gate', daemonId: 'd1', integrationId: 'i1' }
  const assignment: SharedBotAssignmentFacts = {
    botUserId: 'UBOT',
    routes: [{ ...target, scope: { channel: 'C1' }, match: { kind: 'decision' } }],
    members: [{ daemonId: 'd1', agentIds: ['gate'] }]
  }
  const shared = (over: Partial<SharedBotMessageFacts> = {}): SharedBotMessageFacts => ({
    platform: 'slack',
    channel: 'C1',
    text: 'hello',
    isDm: false,
    mentionedBots: [],
    sender: { id: 'U7', isBot: false },
    ...over
  })

  it('routes a human message and a human @mention to the decision owner', () => {
    expect(arbitrateSharedBot(assignment, shared(), new Map())).toEqual(target)
    expect(arbitrateSharedBot(assignment, shared({ mentionedBots: ['UBOT'] }), new Map())).toEqual(target)
  })

  it('seats an ownerAsDefault decision owner below keyword and continuity', () => {
    const other = { agentId: 'other', daemonId: 'd2', integrationId: 'i2' }
    const linear: SharedBotAssignmentFacts = {
      ...assignment,
      ownerAsDefault: true,
      routes: [...assignment.routes, { ...other, match: { kind: 'keyword', value: 'other' } }],
      members: [
        { daemonId: 'd1', agentIds: ['gate'] },
        { daemonId: 'd2', agentIds: ['other'] }
      ]
    }
    const addressed = shared({ platform: 'linear', mentionedBots: ['UBOT'] })
    expect(arbitrateSharedBot(linear, addressed, new Map())).toEqual(target)
    expect(arbitrateSharedBot(linear, { ...addressed, text: 'other please' }, new Map())).toEqual(other)
    // A session bound to another agent keeps its one writer.
    const bound = new Map([['C1/S1', other]])
    expect(arbitrateSharedBot(linear, { ...addressed, thread: 'S1' }, bound)).toEqual(other)
    // An unaddressed message reaches no default seat.
    expect(arbitrateSharedBot(linear, shared({ platform: 'linear' }), new Map())).toBeNull()
  })

  it('does not route a verified agent author through the decision rung', () => {
    const peerAssignment: SharedBotAssignmentFacts = {
      ...assignment,
      members: [{ daemonId: 'd1', agentIds: ['gate', 'author'] }]
    }
    expect(
      arbitrateSharedBot(peerAssignment, shared({ sender: { id: 'UBOT', isBot: true } }), new Map(), 'author')
    ).toBeNull()
  })
})

describe('affinityDenied (the explicit-address fence)', () => {
  // The rule shape the CP actually compiles for this trigger: the unscoped mention
  // default, carrying the fence. `match.kind` stays 'mention' — a rule with kind
  // 'auto' would join every agent through `automaticAgents` regardless of the fence,
  // which is what `any` means and is NOT what this trigger means.
  const fenced = (agentId: string, over: Partial<ActivationRule> = {}) =>
    rule({ agentId, match: { kind: 'mention' }, botUserId: `B-${agentId}`, affinityDenied: ['C1'], ...over })

  it('denies an unaddressed message to the thread owner', () => {
    // The regression this whole change exists for: today affinity delivers this.
    const rules = [fenced('a1')]
    expect(routeRules(msg({ thread: 't1' }), rules, () => 'a1')).toBeNull()
  })

  it('admits a reply to the owner', () => {
    const rules = [fenced('a1')]
    expect(routeRules(msg({ thread: 't1', replyToAuthor: 'a1' }), rules, () => 'a1')).toMatchObject({
      agentId: 'a1',
      via: 'thread'
    })
  })

  it('routes a reply to a different agent to nobody', () => {
    // A reply is an address to ONE agent; the owner must not inherit it.
    const rules = [fenced('a1')]
    expect(routeRules(msg({ thread: 't1', replyToAuthor: 'a2' }), rules, () => 'a1')).toBeNull()
  })

  it('still routes an @-mention — the fence is not Off', () => {
    // Rung 1 never consults continuityAdmits, which is exactly why this trigger is
    // not `off`.
    const rules = [fenced('a1', { botUserId: 'U1' })]
    expect(routeRules(msg({ mentionedBots: ['U1'] }), rules, () => null)).toMatchObject({
      agentId: 'a1',
      via: 'mention'
    })
  })

  it('leaves an unfenced channel alone', () => {
    const rules = [rule({ agentId: 'a1' })]
    expect(routeRules(msg({ thread: 't1' }), rules, () => 'a1')).toMatchObject({ agentId: 'a1', via: 'thread' })
  })

  it('denies participants without a reply, and admits the reply author', () => {
    const rules = [fenced('a1'), fenced('a2')]
    expect(participantAgents(msg({ thread: 't1' }), rules, ['a1', 'a2'])).toEqual([])
    expect(participantAgents(msg({ thread: 't1', replyToAuthor: 'a1' }), rules, ['a1', 'a2'])).toEqual(['a1'])
  })

  it('the multi-agent case routes through participants alone', () => {
    // `threadOwner` returns null when 2+ agents share a thread, so rung 2 delivers
    // nothing and `participantAgents` is the ONLY path — a single-agent test misses it.
    const rules = [fenced('a1'), fenced('a2')]
    const peers = conversationPeers(msg({ thread: 't1', replyToAuthor: 'a1' }), rules, ['a1', 'a2'])
    expect(peers.peers).toEqual(['a1'])
    expect(routeRules(msg({ thread: 't1', replyToAuthor: 'a1' }), rules, () => null)).toBeNull()
  })

  it('does not revive a dormant owner', () => {
    // `threadOwner` falls back to `closedSessionAgents`, so the fence has to deny what
    // it returns rather than check liveness itself.
    const rules = [fenced('a1')]
    expect(routeRules(msg({ thread: 't1' }), rules, () => 'a1')).toBeNull()
  })

  it('leaves the verified-agent delivery gate unchanged', () => {
    // conversationAdmitsAgent reproduces OFF, not this trigger: an agent delivery is
    // explicit by construction and must keep reaching a fenced conversation.
    const rules = [fenced('a1')]
    expect(conversationAdmitsAgent(rules, 'a1', 'C1')).toBe(true)
  })
})

// A thread that carries its own trigger ignores the enclosing channel: its own rules AND
// its channel's fences. Both effects live in the one scope predicate, so every rung inherits them.
describe('overriddenThreads (a topic that carries its own trigger)', () => {
  const tgMsg = (over: Partial<ActivationMessageFacts> = {}) =>
    msg({ platform: 'telegram', channel: '-100', thread: '7', ...over })
  const autoRule = () => rule({ agentId: 'a1', scope: { channel: '-100' }, match: { kind: 'auto' } })
  const own = [{ channel: '-100', thread: '7' }]

  it("a group's auto rule does not fire in an overridden thread", () => {
    expect(routeRules(tgMsg(), [autoRule()], () => null)).toMatchObject({ agentId: 'a1' })
    expect(routeRules(tgMsg(), [{ ...autoRule(), overriddenThreads: own }], () => null)).toBeNull()
  })

  it('an overridden thread still answers an @-mention — the unscoped default is never suppressed', () => {
    const rules = [rule({ agentId: 'a1', overriddenThreads: own }), autoRule()]
    expect(routeRules(tgMsg({ mentionedBots: ['U1'], text: '<@U1>' }), rules, () => null)).toMatchObject({
      agentId: 'a1',
      via: 'mention'
    })
  })

  it("a thread-scoped rule of its own wins over the group's channel-scoped one", () => {
    const rules = [
      { ...autoRule(), overriddenThreads: own },
      {
        ...rule({ agentId: 'a2', scope: { channel: '-100', thread: '7' }, match: { kind: 'auto' } }),
        overriddenThreads: own
      }
    ]
    expect(routeRules(tgMsg(), rules, () => null)).toMatchObject({ agentId: 'a2', via: 'auto' })
  })

  it('a channel-wide mute does not silence an overridden thread; a thread-shaped one does', () => {
    const scoped = rule({ agentId: 'a1', scope: { channel: '-100', thread: '7' }, match: { kind: 'auto' } })
    const channelWide = [{ ...scoped, mutedChannels: ['-100'], overriddenThreads: own }]
    expect(routeRules(tgMsg(), channelWide, () => null)).toMatchObject({ agentId: 'a1' })
    const threadShaped = [{ ...scoped, mutedChannels: own, overriddenThreads: own }]
    expect(routeRules(tgMsg(), threadShaped, () => null)).toBeNull()
  })

  it('does not revive a channel-scoped rule through the affinity rung', () => {
    expect(routeRules(tgMsg(), [rule({ agentId: 'a1', overriddenThreads: own })], () => 'a1')).toMatchObject({
      agentId: 'a1',
      via: 'thread'
    })
    const silent = [rule({ agentId: 'a1', scope: { channel: '-100' }, overriddenThreads: own })]
    expect(routeRules(tgMsg(), silent, () => 'a1')).toBeNull()
  })

  it('an unrelated thread ref leaves the channel reachable', () => {
    const rules = [{ ...autoRule(), overriddenThreads: [{ channel: '-100', thread: '999' }] }]
    expect(routeRules(tgMsg(), rules, () => null)).toMatchObject({ agentId: 'a1' })
  })

  it('a channel-wide affinityDenied does not reach an overridden thread, so a mention topic re-admits replies', () => {
    const topic = { ...rule({ agentId: 'a1' }), affinityDenied: ['-100'], overriddenThreads: own }
    expect(routeRules(tgMsg(), [topic], () => 'a1')).toMatchObject({ agentId: 'a1', via: 'thread' })
  })

  it('gates participants by the thread own fence', () => {
    const rules = [autoRule(), { ...rule({ agentId: 'a2', scope: { channel: '-100' } }), overriddenThreads: own }]
    expect(participantAgents(tgMsg(), rules, ['a1', 'a2'])).toEqual(['a1'])
  })
})

describe('conversationAdmitsAgent with a thread', () => {
  const own = [{ channel: 'C1', thread: 'T1' }]
  const rules = [
    rule({ agentId: 'a1', mutedChannels: ['C1'], overriddenThreads: own }),
    rule({ agentId: 'a2', scope: { channel: 'C1' }, overriddenThreads: own })
  ]
  it('a channel-wide mute does not reach an overridden thread', () => {
    expect(conversationAdmitsAgent(rules, 'a1', 'C1')).toBe(false)
    expect(conversationAdmitsAgent(rules, 'a1', 'C1', 'T1')).toBe(true)
  })
})
