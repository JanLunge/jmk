import { expect, test } from 'vitest'
import { configReportId } from '../../src/lib/transport'

const collection = (usagePage: number, reportId: number) => ({ usagePage, usage: 1, inputReports: [{ reportId }], outputReports: [{ reportId }] }) as HIDCollectionInfo

test('over USB the configurator channel is a device of its own, with unnumbered reports', () => {
  expect(configReportId({ collections: [collection(0xff4a, 0)] })).toBe(0)
})

test('over Bluetooth the channel is found among the keyboard\'s reports by its number', () => {
  expect(configReportId({ collections: [collection(0x01, 1), collection(0x0c, 2), collection(0x01, 3), collection(0xff4a, 4)] })).toBe(4)
})
