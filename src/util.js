import { RANDOM_CHARS } from './config.js'

export function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export function randomSuffix(length) {
  let text = ''
  for (let index = 0; index < length; index += 1) {
    text += RANDOM_CHARS[Math.floor(Math.random() * RANDOM_CHARS.length)]
  }
  return text
}

/** Normalize task text the same way the app does. */
export function normalizeText(value) {
  return String(value).replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\t/g, ' ')
}
