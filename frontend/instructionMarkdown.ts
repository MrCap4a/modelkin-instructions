import MarkdownIt from 'markdown-it'

type Introduction = { text: string; image: string | null }
type MarkdownStep = { title: string; body: string; level: string | null; image: string | null }
export type Instruction = { title: string; grouped: boolean; introduction?: Introduction; steps: MarkdownStep[] }

const markdown = new MarkdownIt()
const header = '<!-- modelkin-md:v1 '
const json = (value: unknown) => JSON.stringify(value).replace(/-/g, () => '\\u002d')
const heading = (value: string) => value.replace(/\s*\n\s*/g, ' ')
const photo = (image: string | null | undefined, alt: string) => image ? `![${alt}](/image/${image})\n\n` : ''

export function exportInstruction(instruction: Instruction) {
  const key = Array.from(crypto.getRandomValues(new Uint8Array(18)), byte => byte.toString(16).padStart(2, '0')).join('')
  const marker = `<!-- modelkin-step:${key} `
  const intro = instruction.introduction
  const metadata = { marker, grouped: instruction.grouped, title: instruction.title, image: intro?.image ?? null }
  return [
    `${header}${json(metadata)} -->\n\n# ${heading(instruction.title)}\n\n${photo(intro?.image, 'Готовая модель')}${intro?.text ?? ''}`,
    ...instruction.steps.map(({title, body, image, level}, index) =>
      `${marker}${json({ title, level, image })} -->\n\n## ${heading(title) || `Шаг ${index + 1}`}\n\n${photo(image, 'Иллюстрация к шагу')}${body}`
    )
  ].join('\n\n')
}

function importModelkin(source: string): Instruction {
  const end = source.indexOf('\n')
  const meta = JSON.parse(source.slice(header.length, end).trimEnd().replace(/ -->$/, ''))
  if (!/^<!-- modelkin-step:[a-f0-9]{36} $/.test(meta.marker)) throw new Error('Некорректная разметка Моделкина.')
  // The marker is unique to this export and cannot be confused with ordinary Markdown headings.
  const [introSection, ...sections] = source.slice(end).split('\n\n' + meta.marker)
  const afterHeading = (section: string) => {
    const start = section.indexOf('\n\n', section.indexOf('\n\n') + 2)
    if (start < 0) throw new Error('Некорректная разметка Моделкина.')
    return section.slice(start + 2)
  }
  const removePhoto = (body: string, marker: string) => marker && body.startsWith(marker) ? body.slice(marker.length) : body
  return {
    title: meta.title,
    grouped: meta.grouped,
    introduction: { text: removePhoto(afterHeading(introSection), photo(meta.image, 'Готовая модель')), image: meta.image },
    steps: sections.map(section => {
      const firstLine = section.slice(0, section.indexOf('\n'))
      const step = JSON.parse(firstLine.replace(/ -->$/, ''))
      return {...step, body: removePhoto(afterHeading(section), photo(step.image, 'Иллюстрация к шагу'))}
    })
  }
}

export function importInstruction(source: string, filename: string): Instruction {
  source = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (source.startsWith(header)) return importModelkin(source)
  if (!source.trim()) throw new Error('Файл пуст.')
  const lines = source.split('\n')
  const tokens = markdown.parse(source, {})
  const headings = tokens.flatMap((token, i) => token.type === 'heading_open' && token.level === 0 && token.map
    ? [{tag: token.tag, start: token.map[0], end: token.map[1], title: tokens[i + 1].content}]
    : [])
  const first = headings[0]
  const titleHeading = first?.tag === 'h1' && lines.slice(0, first.start).join('').trim() === '' ? first : undefined
  const title = titleHeading?.title || filename.replace(/\.(?:md|markdown)$/i, '') || 'Импортированная инструкция'
  const start = titleHeading?.end ?? 0
  const sections = headings.filter(item => item.tag === 'h2' && item.start >= start)
  const unassigned = { level: null, image: null }
  if (!sections.length) {
    const body = lines.slice(start).join('\n')
    return { title, grouped: false, steps: body.trim() ? [{...unassigned, title: '', body}] : [] }
  }
  return {
    title, grouped: false,
    introduction: { text: lines.slice(start, sections[0].start).join('\n').trim(), image: null },
    steps: sections.map((item, index) => ({
      ...unassigned, title: item.title,
      body: lines.slice(item.end, sections[index + 1]?.start).join('\n')
    }))
  }
}
