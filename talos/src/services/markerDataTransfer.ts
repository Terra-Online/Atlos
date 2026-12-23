export const markerFileAccept = '.oem,.json';

export {
    exportMarkerData,
    importMarkerData,
    isValidMarkerExportData,
} from '@/platform/storage/browser';
export type { MarkerExportData } from '@/platform/storage/browser';
export { RecordCompressionError } from '@/platform/storage/record';
