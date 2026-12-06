import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MODEL_FEATURE_SCHEMA_VERSION, modelExportSchema } from '@shared/schemas/modelExport'

/**
 * The Python training tool (tools/model) and the app read the same export file. These fixtures
 * are checked by the Python tests too (tools/model/tests/test_schema.py), so a field changed on
 * one side only fails a test on the other.
 */

function fixture(name: string): unknown {
  const path = resolve(process.cwd(), 'tools/model/tests/fixtures', name)
  return JSON.parse(readFileSync(path, 'utf8'))
}

describe('training tool fixtures match the export schema', () => {
  it('a file without titles', () => {
    const file = modelExportSchema.parse(fixture('export_v1.json'))
    expect(file.rows).toHaveLength(14)
    expect(file.channel.titlesIncluded).toBe(false)
  })

  it('a file with titles', () => {
    const file = modelExportSchema.parse(fixture('export_v1_titles.json'))
    expect(file.rows.every((r) => r.titleData !== undefined)).toBe(true)
  })

  it('both sides agree on the schema version', () => {
    const file = modelExportSchema.parse(fixture('export_v1.json'))
    expect(file.schemaVersion).toBe(MODEL_FEATURE_SCHEMA_VERSION)
  })
})
