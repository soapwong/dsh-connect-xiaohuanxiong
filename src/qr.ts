/**
 * Pure, zero-dependency ISO/IEC 18004 QR Code (Byte mode, ECC Level L,
 * Versions 1..10) matrix encoder + SVG & Unicode terminal renderers.
 *
 * Node-free so it can run on the Host, in `lib/bin.js`, and in tests without
 * adding any external npm dependency.
 */

interface VersionSpec {
  version: number
  totalCodewords: number
  ecCodewordsPerBlock: number
  blocksGroup1: number
  dataPerBlockGroup1: number
  blocksGroup2: number
  dataPerBlockGroup2: number
  alignmentCenters: readonly number[]
}

// ISO/IEC 18004 Table 9 & Annex E for Error Correction Level L (Versions 1..10, up to 271 bytes)
const VERSION_SPECS_L: readonly VersionSpec[] = [
  { version: 1, totalCodewords: 26, ecCodewordsPerBlock: 7, blocksGroup1: 1, dataPerBlockGroup1: 19, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [] },
  { version: 2, totalCodewords: 44, ecCodewordsPerBlock: 10, blocksGroup1: 1, dataPerBlockGroup1: 34, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 18] },
  { version: 3, totalCodewords: 70, ecCodewordsPerBlock: 15, blocksGroup1: 1, dataPerBlockGroup1: 55, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 22] },
  { version: 4, totalCodewords: 100, ecCodewordsPerBlock: 20, blocksGroup1: 1, dataPerBlockGroup1: 80, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 26] },
  { version: 5, totalCodewords: 134, ecCodewordsPerBlock: 26, blocksGroup1: 1, dataPerBlockGroup1: 108, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 30] },
  { version: 6, totalCodewords: 172, ecCodewordsPerBlock: 18, blocksGroup1: 2, dataPerBlockGroup1: 68, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 34] },
  { version: 7, totalCodewords: 196, ecCodewordsPerBlock: 20, blocksGroup1: 2, dataPerBlockGroup1: 78, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecCodewordsPerBlock: 24, blocksGroup1: 2, dataPerBlockGroup1: 97, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecCodewordsPerBlock: 30, blocksGroup1: 2, dataPerBlockGroup1: 116, blocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecCodewordsPerBlock: 18, blocksGroup1: 2, dataPerBlockGroup1: 68, blocksGroup2: 2, dataPerBlockGroup2: 69, alignmentCenters: [6, 28, 50] },
]

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if ((x & 0x100) !== 0) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]!
    for (let j = 0; j < poly.length; j += 1) {
      next[j]! ^= poly[j]!
      next[j + 1]! ^= gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j]! ^= gfMul(gen[j + 1]!, factor)
      }
    }
  }
  return rem
}

function selectSpec(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS_L) {
    const dataCapacityBytes =
      spec.blocksGroup1 * spec.dataPerBlockGroup1 + spec.blocksGroup2 * spec.dataPerBlockGroup2
    const countBits = spec.version <= 9 ? 8 : 16
    const overheadBytes = Math.ceil((4 + countBits) / 8)
    if (byteLength + overheadBytes <= dataCapacityBytes) return spec
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max supported is 271 bytes)`)
}

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalDataCodewords =
    spec.blocksGroup1 * spec.dataPerBlockGroup1 + spec.blocksGroup2 * spec.dataPerBlockGroup2
  const bits: number[] = []
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1)
  }

  // Mode indicator: Byte mode = 0100
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)

  const capacityBits = totalDataCodewords * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  pushBits(0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)

  const dataBytes = new Uint8Array(totalDataCodewords)
  const filledBytes = bits.length / 8
  for (let i = 0; i < filledBytes; i += 1) {
    let v = 0
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i * 8 + b]!
    dataBytes[i] = v
  }
  for (let i = filledBytes; i < totalDataCodewords; i += 1) {
    dataBytes[i] = (i - filledBytes) % 2 === 0 ? 0xec : 0x11
  }

  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < spec.blocksGroup1; i += 1) {
    const block = dataBytes.subarray(offset, offset + spec.dataPerBlockGroup1)
    offset += spec.dataPerBlockGroup1
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, spec.ecCodewordsPerBlock))
  }
  for (let i = 0; i < spec.blocksGroup2; i += 1) {
    const block = dataBytes.subarray(offset, offset + spec.dataPerBlockGroup2)
    offset += spec.dataPerBlockGroup2
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, spec.ecCodewordsPerBlock))
  }

  const out = new Uint8Array(spec.totalCodewords)
  let pos = 0
  const maxDataLen = Math.max(spec.dataPerBlockGroup1, spec.dataPerBlockGroup2)
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const block of dataBlocks) {
      if (col < block.length) out[pos++] = block[col]!
    }
  }
  for (let col = 0; col < spec.ecCodewordsPerBlock; col += 1) {
    for (const block of ecBlocks) {
      out[pos++] = block[col]!
    }
  }
  return out
}

function formatInfoBits(mask: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}

function versionInfoBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  return (version << 12) | rem
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function penaltyScore(modules: boolean[][]): number {
  const size = modules.length
  let score = 0

  // Rule 1: runs of >=5 same color
  for (let r = 0; r < size; r += 1) {
    let runH = 1
    let runV = 1
    for (let c = 1; c < size; c += 1) {
      if (modules[r]![c] === modules[r]![c - 1]) {
        runH += 1
        if (runH === 5) score += 3
        else if (runH > 5) score += 1
      } else {
        runH = 1
      }
      if (modules[c]![r] === modules[c - 1]![r]) {
        runV += 1
        if (runV === 5) score += 3
        else if (runV > 5) score += 1
      } else {
        runV = 1
      }
    }
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r]![c]
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        score += 3
      }
    }
  }

  // Rule 4: dark ratio balance
  let dark = 0
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) if (modules[r]![c]) dark += 1
  }
  const total = size * size
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
  if (k > 0) score += k * 10

  return score
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const spec = selectSpec(bytes.length)
  const size = spec.version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunction = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    modules[r]![c] = dark
    isFunction[r]![c] = true
  }

  // Finder patterns + separators
  const placeFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunction(top + dr, left + dc, inOuter && (onBorder || inCore))
      }
    }
  }
  placeFinder(0, 0)
  placeFinder(0, size - 7)
  placeFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunction(6, i, i % 2 === 0)
    setFunction(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const centers = spec.alignmentCenters
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
        continue
      }
      const cr = centers[i]!
      const cc = centers[j]!
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFunction(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunction(8, i, false)
      setFunction(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunction(8, size - 1 - i, false)
    setFunction(size - 1 - i, 8, false)
  }
  setFunction(size - 8, 8, true)

  // Version info (versions >= 7)
  if (spec.version >= 7) {
    const vBits = versionInfoBits(spec.version)
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunction(b, a, bit)
      setFunction(a, b, bit)
    }
  }

  // Place data + EC bits in zigzag upward/downward pairs
  const codewords = buildCodewords(bytes, spec)
  let bitIdx = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let dc = 0; dc < 2; dc += 1) {
        const c = right - dc
        if (isFunction[r]![c]) continue
        let dark = false
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) !== 0
          bitIdx += 1
        }
        modules[r]![c] = dark
      }
    }
    upward = !upward
  }

  const drawFormatBits = (grid: boolean[][], mask: number): void => {
    const bits = formatInfoBits(mask)
    for (let i = 0; i <= 5; i += 1) grid[8]![i] = ((bits >>> (14 - i)) & 1) !== 0
    grid[8]![7] = ((bits >>> 8) & 1) !== 0
    grid[8]![8] = ((bits >>> 7) & 1) !== 0
    grid[7]![8] = ((bits >>> 6) & 1) !== 0
    for (let i = 9; i < 15; i += 1) grid[14 - i]![8] = ((bits >>> (14 - i)) & 1) !== 0

    for (let i = 0; i < 8; i += 1) grid[8]![size - 1 - i] = ((bits >>> i) & 1) !== 0
    for (let i = 0; i < 7; i += 1) grid[size - 7 + i]![8] = ((bits >>> (14 - i)) & 1) !== 0
    grid[size - 8]![8] = true
  }

  // Choose lowest-penalty mask among 0..7
  let bestGrid: boolean[][] | undefined
  let bestScore = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (!isFunction[r]![c] && maskPredicate(mask, r, c) ? !val : val)),
    )
    drawFormatBits(candidate, mask)
    const score = penaltyScore(candidate)
    if (score < bestScore) {
      bestScore = score
      bestGrid = candidate
    }
  }

  return bestGrid!
}

export function renderQrSvg(text: string, margin = 2): string {
  const matrix = encodeQrMatrix(text)
  const n = matrix.length
  const viewSize = n + margin * 2
  const parts: string[] = []
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (matrix[r]![c]) parts.push(`M${c + margin},${r + margin}h1v1h-1z`)
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">`,
    `<rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/>`,
    `<path d="${parts.join('')}" fill="#111827"/>`,
    '</svg>',
  ].join('')
}

export function renderQrTerminal(text: string, margin = 2): string {
  const matrix = encodeQrMatrix(text)
  const n = matrix.length
  const total = n + margin * 2
  const isDark = (r: number, c: number): boolean => {
    const mr = r - margin
    const mc = c - margin
    if (mr < 0 || mr >= n || mc < 0 || mc >= n) return false
    return matrix[mr]![mc]!
  }
  // Light background border using half-blocks (dark = space or inverted? Terminals vary in fg/bg;
  // rendering white quiet-zone blocks around dark spaces makes QR scannable on BOTH dark & light terminals!)
  const lines: string[] = []
  for (let r = 0; r < total; r += 2) {
    let line = ''
    for (let c = 0; c < total; c += 1) {
      const topDark = isDark(r, c)
      const botDark = r + 1 < total ? isDark(r + 1, c) : false
      // Draw white modules as full blocks (`█`) and dark modules as empty (` `) when on dark terminal,
      // Wait: standard `qrcode-terminal --small` draws light=█, dark=' ' (topLight & botLight -> █, topLight & botDark -> ▀, topDark & botLight -> ▄, topDark & botDark -> ' ')
      const topLight = !topDark
      const botLight = r + 1 < total ? !botDark : false
      if (topLight && botLight) line += '█'
      else if (topLight && !botLight) line += '▀'
      else if (!topLight && botLight) line += '▄'
      else line += ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}
