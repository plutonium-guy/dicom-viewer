declare module '@cornerstonejs/codec-charls/decodewasmjs' {
  const factory: unknown;
  export default factory;
}
declare module '@cornerstonejs/codec-openjpeg/decodewasmjs' {
  const factory: unknown;
  export default factory;
}
declare module '@cornerstonejs/codec-charls/decodewasm?url' {
  const url: string;
  export default url;
}
declare module '@cornerstonejs/codec-openjpeg/decodewasm?url' {
  const url: string;
  export default url;
}

/** dcmjs ships no types; only the parts used here are described. */
declare module 'dcmjs' {
  type RawDict = Record<string, { vr: string; Value?: unknown[] }>;
  interface DicomMessageInstance {
    meta: RawDict;
    dict: RawDict;
    write(): ArrayBuffer;
  }
  const dcmjs: {
    data: {
      DicomMessage: { readFile(buffer: ArrayBuffer): DicomMessageInstance };
      DicomDict: new (meta: RawDict) => DicomMessageInstance;
      DicomMetaDictionary: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        naturalizeDataset(dict: RawDict): Record<string, any>;
        denaturalizeDataset(ds: object): RawDict;
        unpunctuateTag(tag: string): string;
        nameMap: Record<string, { tag: string; name: string; vr: string }>;
        dictionary: Record<string, { tag: string; name: string; vr: string }>;
      };
    };
  };
  export default dcmjs;
}

declare module 'jpeg-lossless-decoder-js' {
  export class Decoder {
    decode(buffer: ArrayBuffer, offset: number, length: number, numBytes: number): Uint8Array | Uint16Array;
  }
}
