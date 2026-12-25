import { randomBytes } from 'node:crypto'

const MOST = 25

export const answerNonce = (messageId: string) => `a${messageId}.${randomBytes(16).toString('base64url')}`.slice(0, MOST)
