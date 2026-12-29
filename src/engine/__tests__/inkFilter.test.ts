import { describe, expect, it } from 'vitest'
import { filterPointsWithOneEuro, OneEuroFilter, readPointerMotion } from '../inkFilter'
import { smoothPoints } from '../pressure'

const hook = (exitX: number) => [[0, 0], [5, 0], [10, 0], [15, 0], [exitX, 5], [exitX * 2 - 15, 10]]
  .map(([x, y], index) => ({ x, y, timestamp: index * 8, pressure: index / 6, tiltX: index, tiltY: -index }))

const motion = (clientX: number, clientY: number, timeStamp: number) => Object.freeze({
  clientX, clientY, timeStamp, type: 'pointermove', buttons: 1, pressure: .5, tiltX: 0, tiltY: 0,
  shiftKey: false, ctrlKey: false, metaKey: false, altKey: false,
})

describe('coalesced pointer motion', () => {
  it('keeps distinct samples in spatial order through inverted and equal timestamps', () => {
    const previous = { event: motion(20, 60, 100), timeStamp: 100 }
    const arc = [motion(21, 59, 92), motion(21.2, 58.8, 92), motion(24, 56, 98), motion(29, 53, 93)]
    const main = motion(34, 52, 101)
    const accepted = readPointerMotion(main, [previous.event, ...arc, { ...arc[3], timeStamp: 95 }, main], previous)

    expect(accepted.map(({ event }) => event)).toEqual([...arc, main])
    expect(accepted.map(({ timeStamp }) => timeStamp)).toEqual([101, 102, 103, 104, 105])
    const nextArc = [motion(34.1, 51.9, 102), motion(34.2, 51.8, 103), motion(35, 52, 104)]
    const continuation = readPointerMotion(nextArc[2], nextArc, accepted.at(-1))
    expect(continuation.map(({ event }) => event)).toEqual(nextArc)
    expect(continuation.map(({ timeStamp }) => timeStamp)).toEqual([106, 107, 108])
    expect(arc.map(({ timeStamp }) => timeStamp)).toEqual([92, 92, 98, 93])
  })

  it('preserves a continuous 450px curved burst after a 40ms stall', () => {
    const arc = Array.from({ length: 11 }, (_, index) => {
      const angle = Math.PI * index / 10
      return motion(250 - 225 * Math.cos(angle), 30 + 225 * Math.sin(angle), 100 + 4 * index)
    })
    const [previous, ...batch] = arc
    const main = batch.pop()!
    const subpixel = motion(batch[0].clientX + .03, batch[0].clientY + .2, 105)
    batch.splice(1, 0, subpixel)
    const accepted = readPointerMotion(main, batch, { event: previous, timeStamp: previous.timeStamp })

    expect(accepted.map(({ event }) => event)).toEqual([...batch, main])
    expect(accepted[5].event.clientY).toBe(255)
    expect(main.clientX - previous.clientX).toBe(450)
  })

  it('rejects non-finite coordinates, screen origin glitches and isolated jump-and-return samples', () => {
    const previous = { event: motion(100, 200, 100), timeStamp: 100 }
    const first = motion(120, 210, 103)
    const next = motion(140, 230, 105)
    const main = motion(460, 310, 140)
    const batch = [first, motion(500, -300, 104), next, motion(0, 0, 106), motion(Infinity, 240, 108)]

    expect(readPointerMotion(main, batch, previous).map(({ event }) => event)).toEqual([first, next, main])
    expect(readPointerMotion(motion(0, 0, 141), [], { event: main, timeStamp: 140 })).toEqual([])
  })

  it('keeps pressure changes, modifiers and the pointerup sample at stationary coordinates', () => {
    const previous = { event: motion(100, 200, 100), timeStamp: 100 }
    const pressure = { ...motion(100, 200, 98), pressure: .7 }
    const modifier = { ...pressure, shiftKey: true }
    const up = { ...modifier, type: 'pointerup', buttons: 0 }

    expect(readPointerMotion(up, [pressure, modifier], previous)).toEqual([
      { event: pressure, timeStamp: 101 }, { event: modifier, timeStamp: 102 }, { event: up, timeStamp: 103 },
    ])
  })
})

describe('adaptive position filtering', () => {
  it('clones the derivative, position and turn history independently', () => {
    const points = hook(11)
    const original = new OneEuroFilter(.6, { minCutoff: 2, dCutoff: 3, beta: .04, cornerBoost: 8 })
    points.slice(0, 4).forEach((point) => original.filter(point))
    const branch = original.clone()
    const alternative = original.clone()
    const expected = points.slice(4).map((point) => original.filter(point))
    expect(alternative.filter({ ...points[4], x: 30 })).not.toEqual(expected[0])
    expect(points.slice(4).map((point) => branch.filter(point))).toEqual(expected)
    expect(new OneEuroFilter(-1).clone().filter(points[0])).toBe(points[0])
  })

  it('keeps fixed endpoints and every sensor value without writing into source samples', () => {
    const points = Object.freeze(hook(15).map((point) => Object.freeze(point)))
    const filtered = filterPointsWithOneEuro(points, .6)
    expect(filtered[0]).toBe(points[0])
    expect(filtered.at(-1)).toBe(points.at(-1))
    expect(filtered[2].x).toBeLessThan(points[2].x)
    for (const [index, { pressure, tiltX, tiltY, timestamp }] of points.entries()) {
      expect(filtered[index]).toMatchObject({ pressure, tiltX, tiltY, timestamp })
    }
    expect(filterPointsWithOneEuro(points, 0)).toEqual(points)
    expect(filterPointsWithOneEuro([], .5)).toEqual([])
  })

  it.each([15, 11])('retains the fold and cuts lag on exit toward x=%s', (exitX) => {
    const points = hook(exitX)
    const boosted = filterPointsWithOneEuro(points, .65)
    const plain = filterPointsWithOneEuro(points, .65, { cornerBoost: 0 })
    const disabled = filterPointsWithOneEuro(points, .65, { cornerAngleDeg: 155 })
    expect(disabled).toEqual(plain)
    expect(boosted[3]).toEqual(points[3])
    expect(plain[3].x).toBeLessThan(points[3].x - 1)
    expect(5 - boosted[4].y).toBeLessThan((5 - plain[4].y) * .4)
    const corner = smoothPoints(points, .75)[3]
    const uniform = smoothPoints(points, .75, undefined, false)[3]
    expect(Math.hypot(15 - corner.x, corner.y)).toBeLessThan(.2 * Math.hypot(15 - uniform.x, uniform.y))
  })

  it('attenuates jitter while keeping up with rapid sweeps', () => {
    const filter = new OneEuroFilter()
    const jitter = Array.from({ length: 80 }, (_, index) =>
      filter.filter({ x: index * .2, y: index % 2 ? .75 : -.75, timestamp: index * 8 }).y).slice(-30)
    expect(Math.max(...jitter) - Math.min(...jitter)).toBeLessThan(.35)
    const sweep = Array.from({ length: 6 }, (_, index) =>
      filter.filter({ x: 56 + 40 * index, y: 0, timestamp: (index + 80) * 8 }))
    expect(sweep[5].x).toBeGreaterThan(244)
  })

  it.each([0, -1, 101, NaN, undefined])('uses exactly 8 ms when the interval is %s', (interval) => {
    const coordinates = (step?: number) => filterPointsWithOneEuro(hook(15).map((point, index) =>
      ({ x: point.x, y: point.y, timestamp: step === undefined ? undefined : index * step })), .4)
      .map(({ x, y }) => [x, y])
    expect(coordinates(interval)).toEqual(coordinates(8))
    expect(coordinates(100)).not.toEqual(coordinates(8))
  })
})
