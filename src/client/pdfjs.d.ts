declare module 'pdfjs-dist/build/pdf.mjs' {
  export const GlobalWorkerOptions: { workerSrc: string }
  export class PDFDataRangeTransport {
    constructor(length: number, initialData: Uint8Array, progressiveDone: boolean)
    requestDataRange(begin: number, end: number): void
    onDataRange(begin: number, chunk: Uint8Array): void
    abort(): void
  }
  export function getDocument(src: unknown): { promise: Promise<any>; destroy(): Promise<void> }
}
