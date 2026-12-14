import '../design/chat-polish.css';

type RecentChat = { id: string; title: string; date?: string };

export function ChatWelcome({ recent, onOpen }: { recent: RecentChat[]; onOpen(id: string): void }) {
  return <section className="ramo-chat-welcome" aria-label="Start a conversation">
    <h1>What are we working on?</h1>
    {recent.length > 0 && <div className="ramo-chat-recent">
      <h2>Continue a chat</h2>
      {recent.map(chat => <button key={chat.id} type="button" onClick={() => onOpen(chat.id)}>
        <span>{chat.title}</span>{chat.date && <small>{chat.date}</small>}
      </button>)}
    </div>}
  </section>;
}
