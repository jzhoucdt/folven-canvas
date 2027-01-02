export interface NibLocateState {
  points: Array<{ x: number; time: number }>
  lastLocateAt: number
}

export function createNibLocateState(): NibLocateState {
  return { points: [], lastLocateAt: Number.NEGATIVE_INFINITY }
}

export function resetNibLocate(state: NibLocateState): void {
  state.points = []
}

export function measureNibShake(
  points: readonly { x: number; y?: number }[], axis: 'x' | 'y', minimumStep = 12,
): { reversals: number; travel: number } {
  let extreme = points[0]?.[axis] ?? 0
  let direction = 0
  let reversals = 0
  let travel = 0
  for (let index = 1; index < points.length; index += 1) {
    const coordinate = points[index][axis] ?? 0
    const delta = coordinate - extreme
    if (delta === 0) continue
    const nextDirection = Math.sign(delta)
    if (nextDirection !== direction) {
      if (Math.abs(delta) < minimumStep) continue
      if (direction !== 0) reversals += 1
      direction = nextDirection
    }
    travel += Math.abs(delta)
    extreme = coordinate
  }
  return { reversals, travel }
}

export function shouldLocateNib(state: NibLocateState, x: number, time: number, buttons: number): boolean {
  if (buttons !== 0) {
    resetNibLocate(state)
    return false
  }

  state.points = [...state.points.filter((point) => time - point.time <= 450), { x, time }]
  const { reversals, travel } = measureNibShake(state.points, 'x', 14)
  if (reversals < 3 || travel < 80 || time - state.lastLocateAt < 900) return false
  state.lastLocateAt = time
  state.points = [{ x, time }]
  return true
}
