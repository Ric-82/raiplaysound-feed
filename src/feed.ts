import { Feed } from 'feed'
import { readCache, saveCache, listCache } from './cache.js'
import { updateStatus, error } from './status.js'
import { log, duration, fetchT, format, parseDate, mapLimit } from './utils.js'

export { buildFeed, buildAll }

const BASE = 'https://www.raiplaysound.it'
const MEDIA_URL = 'https://creativemedia'
const MEDIA_URL_FULL = 'https://creativemedia{0}-rai-it.akamaized.net/'
const PATTERN = /ostr(?<number>\d+)\/(?<file>.*?mp\d)/

async function isAlive(url: string) {
  try {
    const res = await fetchT(url, { method: 'HEAD' })
    return res.ok
  } catch {
    return false
  }
}

async function resolveMp3(relinker: string) {
  const res = await fetchT(relinker, { method: 'HEAD', redirect: 'follow' })
  let url = res.url

  // HLS playlist (vodN-rai-it): the same file is served directly by creativemedia3
  const hls = /\/podcastcdn\/(?<path>.*?\.mp\d)\/playlist\.m3u8/.exec(url)?.groups?.path
  if (hls) {
    const direct = format(MEDIA_URL_FULL, 3) + 'podcastcdn/' + hls
    return (await isAlive(direct)) ? direct : url.split('?')[0]!
  }

  if (!url.startsWith(MEDIA_URL)) {
    const { number, file } = PATTERN.exec(url)?.groups ?? {}
    if (!file) throw new Error(`Could not resolve ${url}`)
    url = format(MEDIA_URL_FULL, number ?? 3) + file
  }

  if (url.endsWith('4')) {
    const alt = url.slice(0, -1) + '3'
    if (await isAlive(alt)) url = alt
  }

  return url
}

async function buildFeed(program: string) {
  const start = performance.now()
  log('SERVE', program)

  const url = `${BASE}/${program}.json`

  const [data, cache] = await Promise.all([
    fetchT(url).then(r => r.json()),
    readCache(program)
  ])

  let modified = false

  const feed = new Feed({
    title: data.podcast_info.title,
    description: data.podcast_info.description,
    id: BASE + data.podcast_info.weblink,
    link: BASE + data.podcast_info.weblink,
    language: 'it',
    image: BASE + data.podcast_info.image,
    updated: new Date(),
    generator: 'https://github.com/Ric-82/raiplaysound-feed',
    feed: `https://ric-82.github.io/raiplaysound-feed/rss/${program}.xml`,
    podcast: true
  })

  // ⭐ PROCESSA SOLO GLI ULTIMI 5 EPISODI
  const episodes = (data.block.cards as any[])
    .sort((a: any, b: any) =>
      new Date(b.track_info.date).getTime() - new Date(a.track_info.date).getTime()
    )
    .slice(0, 5)

  const currentEps = new Set<string>()

  for (const ep of episodes) {
    const id = ep.uniquename
    const now = Date.now()
    const cached = cache[id]

    try {
      if (!cached) {
        const mp3 = await resolveMp3(ep.downloadable_audio?.url ?? ep.audio.url)
        log('NEW', program, ep.title)
        modified = true
        cache[id] = {
          mp3,
          date: parseDate(ep.track_info.date, ep.create_time),
          resolvedAt: now
        }
      }
    } catch (err) {
      error(program, `${ep.title} / ${ep.episode_title}: ${(err as Error).message}`)
    }

    currentEps.add(id)
  }

  // ⭐ Rimuovi dalla cache gli episodi non più presenti tra gli ultimi 5
  const missing = Object.keys(cache).filter(id => !currentEps.has(id))
  for (const id of missing) {
    log('DELETE', program, id)
    delete cache[id]
  }

  await saveCache(program, cache)

  const items = Object.entries(cache)
    .map(([id, val]) => ({ id, ...val! }))
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())

  for (const item of items) {
    const ep = episodes.find((e: any) => e.uniquename === item.id)
    feed.addItem({
      title: ep.episode_title ?? ep.title,
      id: item.id,
      link: BASE + ep.weblink,
      description: ep.description,
      date: new Date(item.date),
      enclosure: {
        url: item.mp3,
        type: item.mp3.endsWith('.m3u8')
          ? 'application/x-mpegURL'
          : item.mp3.endsWith('3')
            ? 'audio/mpeg'
            : 'audio/mp4'
      }
    })
  }

  log('DONE', `${items.length}eps in`, duration(performance.now() - start))
  updateStatus(program, items, modified)

  return feed.rss2()
}

async function buildAll() {
  const entries = await listCache()
  await mapLimit(entries, 5, async program => {
    await new Promise(r => setTimeout(r, 50 + Math.random() * 150))
    try {
      await buildFeed(program)
    } catch (err) {
      error(program, (err as Error).message)
    }
  })
}
