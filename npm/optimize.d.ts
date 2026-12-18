export interface OptimizeGlbOptions {
    /** Fraction of triangles to retain per primitive. Default 1. */
    ratio?: number;
    /** Longest edge of each embedded texture. Omit to copy original bytes. */
    maxTextureSize?: number;
    /** JPEG only. PNG alpha and format are preserved. */
    jpegQuality?: number;
    signal?: AbortSignal;
}
/** Initialize WASM first. Run in a dedicated worker for large inputs. */
export declare function optimizeGlb(bytes: Uint8Array, options?: OptimizeGlbOptions): Promise<{
    bytes: Uint8Array<ArrayBuffer>;
    trianglesBefore: number;
    trianglesAfter: number;
    resized: number;
    removedTangents: number;
}>;
