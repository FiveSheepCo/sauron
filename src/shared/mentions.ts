/**
 * `#12` in a note refers to incident 12, like issue references on GitHub. A `#` right after a
 * letter, digit, `&`, `/`, or another `#` doesn't count (`page#3`, `&#39;`, `##1`).
 */
const MENTION = /(?<![\w&/#])#(\d{1,9})\b/g

/** The incident numbers a text mentions, each once, in order of first mention. */
export function mentionedNumbers(text: string): number[] {
    return [
        ...new Set([...text.matchAll(MENTION)].map(match => Number(match[1]))),
    ]
}

/** Splits a text into plain parts and mentions, for rendering mentions as links. */
export function splitMentions(
    text: string,
): ({ text: string } | { number: number; text: string })[] {
    const parts: ({ text: string } | { number: number; text: string })[] = []
    let last = 0
    for (const match of text.matchAll(MENTION)) {
        if (match.index > last)
            parts.push({ text: text.slice(last, match.index) })
        parts.push({ number: Number(match[1]), text: match[0] })
        last = match.index + match[0].length
    }
    if (last < text.length) parts.push({ text: text.slice(last) })
    return parts
}
