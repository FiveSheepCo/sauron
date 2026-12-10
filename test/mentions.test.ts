import { describe, expect, it } from 'vitest'
import { mentionedNumbers, splitMentions } from '../src/shared/mentions.ts'

describe('incident mentions', () => {
    it('finds #numbers, each once, but not inside words, URLs, or entities', () => {
        expect(
            mentionedNumbers(
                '#3 broke again (see #12, #3). Not page#4, a/#5, &#39;, ##6, or #7a.',
            ),
        ).toEqual([3, 12])
        expect(mentionedNumbers('(#8)\n#9: done')).toEqual([8, 9])
    })

    it('splits text around mentions', () => {
        expect(splitMentions('See #12 and #3.')).toEqual([
            { text: 'See ' },
            { number: 12, text: '#12' },
            { text: ' and ' },
            { number: 3, text: '#3' },
            { text: '.' },
        ])
        expect(splitMentions('none')).toEqual([{ text: 'none' }])
    })
})
