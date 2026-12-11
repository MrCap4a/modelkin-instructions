import { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter } from '@zip.js/zip.js'
import { exportInstruction, importInstruction } from './instructionMarkdown'
import type { Instruction } from './instructionMarkdown'

const megabyte = 1024 * 1024
const archiveLimit = 256 * megabyte
const markdownLimit = 12 * megabyte
const imageLimit = 10 * megabyte
const imageCountLimit = 1000
const markdownEntry = 'instruction.md'
const localImage = /(?<![\w/.:])\/image\/([a-f0-9]{40})(?![\w/])/g
const packedImage = /(?<![\w/.:])images\/([a-f0-9]{40})\.webp(?![\w/])/g
const packedFilename = /^images\/[a-f0-9]{40}\.webp$/
const imagePath = (id: string) => `images/${id}.webp`
const zipOptions = { useWebWorkers: false }

function imageIds(instruction: Instruction) {
  const ids = new Set<string>()
  if (instruction.introduction?.image) ids.add(instruction.introduction.image)
  for (const step of instruction.steps) {
    if (step.image) ids.add(step.image)
    for (const [, id] of step.body.matchAll(localImage)) ids.add(id)
  }
  return ids
}

export async function exportInstructionArchive(instruction: Instruction) {
  const ids = imageIds(instruction)
  if (ids.size > imageCountLimit) throw new Error('В архив можно включить до 1000 фотографий.')
  const source = exportInstruction(instruction).replace(localImage, (_, id) => imagePath(id))
  const text = new Blob([source])
  if (text.size > markdownLimit) throw new Error('Текст инструкции превышает 12 МБ.')
  let size = text.size
  const writer = new ZipWriter(new BlobWriter('application/zip'), { ...zipOptions, level: 0 })
  try {
    await writer.add(markdownEntry, new TextReader(source))
    for (const id of ids) {
      const response = await fetch(`/image/${id}`)
      if (!response.ok) throw new Error('Не удалось скачать фотографию для архива. Проверьте изображения в инструкции.')
      const photo = await response.blob()
      size += photo.size
      if (photo.size > imageLimit || size > archiveLimit) throw new Error('Лимит архива — 256 МБ, одной фотографии — 10 МБ.')
      await writer.add(imagePath(id), new BlobReader(photo))
    }
    const archive = await writer.close()
    if (archive.size > archiveLimit) throw new Error('Архив превышает 256 МБ.')
    return archive
  } catch (error) {
    await writer.close().catch(() => {})
    throw error
  }
}

export async function importInstructionArchive(file: File, upload: (photo: File) => Promise<string>, validate: (instruction: Instruction) => string) {
  if (file.size > archiveLimit) throw new Error('Архив превышает 256 МБ.')
  const reader = new ZipReader(new BlobReader(file), zipOptions)
  try {
    const entries = new Map<string, Blob>()
    let size = 0
    let count = 0
    for await (const entry of reader.getEntriesGenerator()) {
      if (++count > imageCountLimit + 2) throw new Error('В архиве слишком много файлов.')
      if (entry.directory || (entry.filename !== markdownEntry && !packedFilename.test(entry.filename))) continue
      if (entries.has(entry.filename)) throw new Error('В архиве повторяются имена файлов.')
      const limit = entry.filename === markdownEntry ? markdownLimit : imageLimit
      if (entry.uncompressedSize > limit || size + entry.uncompressedSize > archiveLimit) throw new Error('В архиве превышен допустимый размер текста или фотографий.')
      const chunks: Blob[] = []
      let written = 0
      const stream = new WritableStream<Uint8Array>({
        write(chunk) {
          written += chunk.byteLength
          size += chunk.byteLength
          if (written > limit || size > archiveLimit) throw new Error('Превышен допустимый размер архива.')
          chunks.push(new Blob([chunk.slice()]))
        }
      })
      await entry.getData(stream, { checkSignature: true })
      entries.set(entry.filename, new Blob(chunks))
    }
    const text = entries.get(markdownEntry)
    if (!text) throw new Error('В архиве нет instruction.md. Выберите ZIP, скачанный из Моделкина.')
    const source = (await text.text()).replace(packedImage, (_, id) => `/image/${id}`)
    const instruction = importInstruction(source, markdownEntry)
    const problem = validate(instruction)
    if (problem) throw new Error(problem)
    const ids = imageIds(instruction)
    for (const id of ids) {
      if (!entries.has(imagePath(id))) throw new Error('В архиве отсутствует фотография из инструкции.')
    }

    const restored = new Map<string, string>()
    for (const id of ids) {
      const photo = entries.get(imagePath(id))!
      restored.set(id, await upload(new File([photo], `${id}.webp`, { type: 'image/webp' })))
    }
    if (instruction.introduction?.image) instruction.introduction.image = restored.get(instruction.introduction.image)!
    for (const step of instruction.steps) {
      if (step.image) step.image = restored.get(step.image)!
      step.body = step.body.replace(localImage, (_, id) => `/image/${restored.get(id)}`)
    }
    return instruction
  } finally {
    await reader.close()
  }
}
