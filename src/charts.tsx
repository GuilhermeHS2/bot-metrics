// Bars from Progress: the components panel has no chart or SVG, and Box only takes a pale tint of a
// tone. Values are written beside the marks because there is no hover.
import { Box, Heading, Progress, Text, type Tone } from 'orca'

const share = (v: number, max: number) => (max > 0 && v > 0 ? Math.max(1, Math.round((v / max) * 100)) : 0)

export type BarItem = { key: string; label: string; value: string; amount: number }

/** Horizontal bars in the order given, scaled to the largest. */
export function Bars({ items }: { items: BarItem[] }) {
  const max = Math.max(0, ...items.map((i) => i.amount))
  return (
    <Box gap="xs">
      {items.map((i) => (
        <Box direction="row" align="center" gap="sm">
          <Box width="36%" shrink={false}>
            <Text size="sm" truncate muted={i.amount === 0}>
              {i.label}
            </Text>
          </Box>
          {/* An empty track reads as a bar: rows with nothing spent get none. */}
          <Box grow>{i.amount > 0 && <Progress label={`${i.label}: ${i.value}`} labelHidden value={share(i.amount, max)} />}</Box>
          <Box width={96} shrink={false} align="end">
            <Text size="sm">{i.value}</Text>
          </Box>
        </Box>
      ))}
    </Box>
  )
}

/** A headline number with its label and an optional line under it. */
export function Stat({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: Tone }) {
  return (
    <Box border radius="md" padding="sm" gap="xs">
      <Text size="xs" muted>
        {label}
      </Text>
      <Heading level={2}>{value}</Heading>
      {note && (
        <Text size="xs" tone={tone} muted={!tone}>
          {note}
        </Text>
      )}
    </Box>
  )
}
