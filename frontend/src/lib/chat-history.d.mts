import type { Message } from '@/types/chat';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export declare function historyToMessages(savedMessages: any[] | undefined, sessionId: string, now?: () => number): Message[];
export declare function completedAnswerTexts(messages: Message[]): Record<string, string>;
