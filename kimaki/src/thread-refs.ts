const LINKS = [
  String.raw`https?:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\/\d+\/(\d{17,20})(?:\/\d+)?`,
  String.raw`https?:\/\/[^\s#<>"']+#\/c\/(\d{17,20})(?:\/\d+)?`,
  String.raw`<#(\d{17,20})>`,
]
const ONE = new RegExp(`^(?:${LINKS.join('|')}|(\\d{17,20}))\\/?$`)
const IN_TEXT = new RegExp(LINKS.join('|'), 'g')
const NUMBER = /(?<![\w/#@&:.-])\d{17,20}(?![\w/-]|\.\w)/g

const idOf = (match: RegExpMatchArray) => match.slice(1).find(Boolean)!

export function threadRef(value: string): string | null {
  const match = ONE.exec(value.trim())
  return match && idOf(match)
}

export function threadRefs(text: string): string[] {
  return [...new Set([...text.matchAll(IN_TEXT)].map(idOf))]
}

export function bareNumbers(text: string): string[] {
  return [...new Set([...text.replace(IN_TEXT, ' ').matchAll(NUMBER)].map((match) => match[0]))]
}
