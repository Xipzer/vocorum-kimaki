import { randomBytes } from 'node:crypto'
import type { REST } from 'discord.js'

const CREATE = /^\/channels\/\d+\/messages$/

export function singleCreates(rest: REST): REST {
  const request = rest.request.bind(rest)
  rest.request = (options) => {
    const body = options.body
    const create = options.method.toUpperCase() === 'POST' && CREATE.test(options.fullRoute) && !!body && typeof body === 'object' && Object.getPrototypeOf(body) === Object.prototype
    return request(create ? { ...options, body: { nonce: randomBytes(16).toString('base64url'), enforce_nonce: true, ...withoutEmpty(body as Record<string, unknown>) } } : options)
  }
  return rest
}

const withoutEmpty = (body: Record<string, unknown>) => Object.fromEntries(Object.entries(body).filter(([key, value]) => !((key === 'nonce' || key === 'enforce_nonce') && !value)))
