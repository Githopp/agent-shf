/** Identity of one backend conversation. Claude Code keeps a session per
 *  agent, so a backend name alone is not enough. JSON keeps arbitrary backend
 *  and agent names unambiguous. */
export function conversationKey(backend: string | null | undefined, agent?: string | null): string {
  return JSON.stringify([backend ?? null, agent || null]);
}
