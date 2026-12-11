// Settings, Connected chats: a card per chat the person listens as (an outside chat service a bridge copies into Meet), saying where it stands in one sentence, what is held, and a Pause switch for the person it listens as.
// Meet decides what is shown and who may press; this draws it. Pause is one write, never retried, and says what it stops: everything in and out of the chat, until turned back on, then it catches up.
import type { MeetConnectedChat } from '@space/workspace'
import { agoText, Block, Done, Say, Switch, useAction, Viewed } from './settings-parts'
import { chatWords, heldWords, PAUSE_WORDS } from './connected-chats'
import { postView, useView } from './views'

/** The first letter of the chat's name, as its tile: the declared icon is not drawn yet. */
const tileOf = (name: string): string => (name.trim()[0] ?? '?').toUpperCase()

/** Pure: one card, as meet answered it, and what its switch asks. */
export function ConnectedChatCard({ chat, now, zone, busy, onPause }: { chat: MeetConnectedChat; now: number; zone?: string; busy: boolean; onPause(paused: boolean): void }) {
  const words = chatWords(chat, now, zone)
  return (
    <section className={`s-card${words.amber ? ' amber' : ''}`} aria-label={chat.name} data-testid="connected-chat" data-chat={chat.id} data-state={chat.state}>
      <div className="s-switchrow">
        <span className="s-tile" aria-hidden="true" data-testid="connected-chat-tile">
          {tileOf(chat.name)}
        </span>
        <div>
          <p className="s-lead">{chat.name}</p>
          <p className="sub">Listens as {chat.listensAs.name}</p>
        </div>
      </div>
      <p className={words.amber ? 's-warn' : undefined} role="status" data-testid="connected-chat-words">
        {words.text}
      </p>
      <dl className="s-facts">
        <dt>Held</dt>
        <dd data-testid="connected-chat-held">{heldWords(chat)}</dd>
        <dt>Bridge last checked in</dt>
        <dd>{chat.checkedInAt === null ? 'never' : agoText(now, chat.checkedInAt)}</dd>
      </dl>
      {chat.reason !== null && <p className="sub">{chat.reason}</p>}
      {chat.mayPause && (
        <div className="s-switchrow s-ruled">
          <Switch on={chat.paused} label={`Pause ${chat.name}`} busy={busy} onChange={onPause} testid="connected-chat-pause" />
          <div>
            <p className="s-lead">Pause</p>
            <p className="sub" data-testid="connected-chat-pause-words">
              {PAUSE_WORDS}
            </p>
          </div>
        </div>
      )}
    </section>
  )
}

/** Pure: the cards, and the one line each press says. */
export function ConnectedChatsPanel({ chats, now, zone, busy, say, done, onPause }: { chats: MeetConnectedChat[]; now: number; zone?: string; busy: boolean; say: ReturnType<typeof useAction>['say']; done: string | null; onPause(chat: string, paused: boolean): void }) {
  return (
    <div data-testid="connected-chats">
      {chats.length === 0 ? (
        <p className="sub" data-testid="connected-chats-none">
          No chat is connected to you.
        </p>
      ) : (
        chats.map((c) => <ConnectedChatCard key={c.id} chat={c} now={now} {...(zone !== undefined && { zone })} busy={busy} onPause={(paused) => onPause(c.id, paused)} />)
      )}
      {say && <Say say={say} />}
      <Done text={done} />
    </div>
  )
}

export function ConnectedChatsSection() {
  const view = useView<MeetConnectedChat[]>('meet/chats')
  const act = useAction()
  const pause = async (chat: string, paused: boolean) => {
    await act.run(
      () => postView<MeetConnectedChat>('meet/chat-pause', { chat, paused }),
      paused ? 'Paused. Nothing goes in or out until you turn it back on.' : 'Resumed. It will catch up.',
    )
    view.reload()
  }
  return (
    <Block title="Connected chats" testid="section-connected-chats">
      <Viewed view={view.state} problem={view.problem} reload={view.reload} loading="Loading your connected chats">
        {(chats) => <ConnectedChatsPanel chats={chats} now={Date.now()} busy={act.busy} say={act.say} done={act.done} onPause={(chat, paused) => void pause(chat, paused)} />}
      </Viewed>
    </Block>
  )
}
