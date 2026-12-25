export type Circle = { writers: readonly string[]; readers: readonly string[]; unknown: number }
export type Rights = 'full' | 'walled'

const within = (inner: readonly string[], outer: readonly string[]) => inner.every((id) => outer.includes(id))

export function rightsOf({ writers, unknown }: Pick<Circle, 'writers' | 'unknown'>, isOwner: (id: string) => boolean): Rights {
  return unknown === 0 && writers.length > 0 && writers.every(isOwner) ? 'full' : 'walled'
}

export function mayPass(from: Circle, to: Circle): { ask: boolean; answer: boolean } {
  const known = from.unknown === 0 && to.unknown === 0
  return {
    ask: known && within(from.writers, to.writers) && within(to.readers, from.readers),
    answer: known && within(from.readers, to.readers),
  }
}
