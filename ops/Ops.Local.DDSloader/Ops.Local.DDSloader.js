const
    filename = op.inUrl("File", [".jpg", ".png", ".webp", ".jpeg", ".avif", ".dds"]),
    tfilter = op.inSwitch("Filter", ["nearest", "linear", "mipmap"]),
    wrap = op.inValueSelect("Wrap", ["repeat", "mirrored repeat", "clamp to edge"], "clamp to edge"),
    aniso = op.inSwitch("Anisotropic", ["0", "1", "2", "4", "8", "16"], "0"),
    dataFrmt = op.inSwitch("Data Format", ["R", "RG", "RGB", "RGBA", "SRGBA"], "RGBA"),
    flip = op.inValueBool("Flip", false),
    unpackAlpha = op.inValueBool("Pre Multiplied Alpha", false),
    active = op.inValueBool("Active", true),
    highSpeedDds = op.inBool("High Speed DDS", true),
    sequenceOptimizeDds = op.inBool("Sequence Optimized DDS", false),
    referenceDds = op.inUrl("Reference DDS", [".dds"]),
    inFreeMemory = op.inBool("Save Memory", true),
    textureOut = op.outTexture("Texture"),
    addCacheBust = op.inBool("Add Cachebuster", false),
    usePatchLoading = op.inBool("Use Patch Loading", true),
    inReload = op.inTriggerButton("Reload"),
    ddsInfoOut = op.outObject("Format Info"),
    width = op.outNumber("Width"),
    height = op.outNumber("Height"),
    ratio = op.outNumber("Aspect Ratio"),
    loaded = op.outBoolNum("Loaded", 0),
    loading = op.outBoolNum("Loading", 0);

const cgl = op.patch.cgl;

op.toWorkPortsNeedToBeLinked(textureOut);
op.setPortGroup("Size", [width, height]);

let loadedFilename = null;
let loadingId = null;
let tex = null;
let cgl_filter = CGL.Texture.FILTER_MIPMAP;
let cgl_wrap = CGL.Texture.WRAP_REPEAT;
let cgl_aniso = 0;
let timedLoader = 0;
let ddsSequenceProfile = null;
let ddsSequenceProfileUrl = null;
let ddsSequenceProfilePromise = null;

unpackAlpha.setUiAttribs({ "hidePort": true });
unpackAlpha.onChange =
    filename.onChange =
    dataFrmt.onChange =
    addCacheBust.onChange =
    usePatchLoading.onChange =
    highSpeedDds.onChange =
    sequenceOptimizeDds.onChange =
    referenceDds.onChange =
    flip.onChange = reloadSoon;
aniso.onChange = tfilter.onChange = onFilterChange;
wrap.onChange = onWrapChange;

tfilter.set("mipmap");
wrap.set("repeat");

textureOut.setRef(CGL.Texture.getEmptyTexture(cgl));

inReload.onTriggered = reloadSoon;

active.onChange = function ()
{
    if (active.get())
    {
        if (loadedFilename != filename.get() || !tex) reloadSoon();
        else textureOut.setRef(tex);
    }
    else
    {
        textureOut.setRef(CGL.Texture.getEmptyTexture(cgl));
        ddsInfoOut.set(null);
        width.set(CGL.Texture.getEmptyTexture(cgl).width);
        height.set(CGL.Texture.getEmptyTexture(cgl).height);
        if (tex)tex.delete();
        op.setUiAttrib({ "extendTitle": "" });
        tex = null;
    }
};

const setTempTexture = function ()
{
    const t = CGL.Texture.getTempTexture(cgl);
    textureOut.setRef(t);
};

function reloadSoon(nocache)
{
    clearTimeout(timedLoader);
    timedLoader = setTimeout(function ()
    {
        realReload(nocache);
    }, 1);
}

function getPixelFormat()
{
    if (dataFrmt.get() == "R") return CGL.Texture.PFORMATSTR_R8UB;
    if (dataFrmt.get() == "RG") return CGL.Texture.PFORMATSTR_RG8UB;
    if (dataFrmt.get() == "RGB") return CGL.Texture.PFORMATSTR_RGB8UB;
    if (dataFrmt.get() == "SRGBA") return CGL.Texture.PFORMATSTR_SRGBA8;

    return CGL.Texture.PFORMATSTR_RGBA8UB;
}

function startPatchLoading(name, file)
{
    if (!usePatchLoading.get()) return null;
    return cgl.patch.loading.start(name, file, op);
}

function finishPatchLoading(id)
{
    if (!usePatchLoading.get()) return null;
    if (!id) return null;
    return cgl.patch.loading.finished(id);
}

function runAssetLoadingTask(taskFn)
{
    if (usePatchLoading.get())
    {
        cgl.patch.loading.addAssetLoadingTask(taskFn);
    }
    else
    {
        taskFn();
    }
}

const DDS_MAGIC = 0x20534444;
const DDS_FOURCC = 0x4;
const DDS_RGB = 0x40;

const FOURCC_DXT1 = 0x31545844;
const FOURCC_DXT3 = 0x33545844;
const FOURCC_DXT5 = 0x35545844;
const FOURCC_DX10 = 0x30315844;
const FOURCC_A16B16G16R16F = 113;
const FOURCC_A32B32G32R32F = 116;

// DXGI format constants used in DDS DX10 headers
const DXGI_FORMAT_R32G32B32A32_FLOAT = 2;
const DXGI_FORMAT_R16G16B16A16_FLOAT = 10;
const DXGI_FORMAT_BC1_UNORM = 71;
const DXGI_FORMAT_BC1_UNORM_SRGB = 72;
const DXGI_FORMAT_BC2_UNORM = 74;
const DXGI_FORMAT_BC3_UNORM = 77;
const DXGI_FORMAT_BC4_UNORM = 80;
const DXGI_FORMAT_BC5_UNORM = 83;
const DXGI_FORMAT_BC6H_UF16 = 95;
const DXGI_FORMAT_BC7_UNORM = 98;

function fourCCToString(fourCC)
{
    const a = String.fromCharCode((fourCC >> 0) & 0xff);
    const b = String.fromCharCode((fourCC >> 8) & 0xff);
    const c = String.fromCharCode((fourCC >> 16) & 0xff);
    const d = String.fromCharCode((fourCC >> 24) & 0xff);

    const str = a + b + c + d;
    if (/^[\x20-\x7E]{4}$/.test(str)) return str;
    return String(fourCC);
}

function decodeRgb565(color)
{
    const r = (color >> 11) & 0x1f;
    const g = (color >> 5) & 0x3f;
    const b = color & 0x1f;

    return [
        (r << 3) | (r >> 2),
        (g << 2) | (g >> 4),
        (b << 3) | (b >> 2)
    ];
}

function colorLerp(c0, c1, a, b, d)
{
    return [
        Math.round((c0[0] * a + c1[0] * b) / d),
        Math.round((c0[1] * a + c1[1] * b) / d),
        Math.round((c0[2] * a + c1[2] * b) / d)
    ];
}

function unpackMask(v, mask)
{
    if (!mask) return 0;

    let shift = 0;
    while (((mask >> shift) & 1) === 0 && shift < 32) shift++;

    let bits = 0;
    while (((mask >> (shift + bits)) & 1) === 1 && (shift + bits) < 32) bits++;

    const max = (1 << bits) - 1;
    if (max <= 0) return 0;

    const component = (v & mask) >>> shift;
    return Math.round((component / max) * 255);
}

function getS3tcExtension(gl)
{
    return gl.getExtension("WEBGL_compressed_texture_s3tc") ||
        gl.getExtension("MOZ_WEBGL_compressed_texture_s3tc") ||
        gl.getExtension("WEBKIT_WEBGL_compressed_texture_s3tc");
}

function getBptcExtension(gl)
{
    return gl.getExtension("EXT_texture_compression_bptc") ||
        gl.getExtension("MOZ_EXT_texture_compression_bptc") ||
        gl.getExtension("WEBKIT_EXT_texture_compression_bptc");
}

function getCompressedInternalFormat(s3tcExt, bptcExt, format)
{
    if (format === "DXT1")
    {
        if (!s3tcExt) return null;
        return s3tcExt.COMPRESSED_RGBA_S3TC_DXT1_EXT;
    }
    if (format === "DXT3")
    {
        if (!s3tcExt) return null;
        return s3tcExt.COMPRESSED_RGBA_S3TC_DXT3_EXT;
    }
    if (format === "DXT5")
    {
        if (!s3tcExt) return null;
        return s3tcExt.COMPRESSED_RGBA_S3TC_DXT5_EXT;
    }
    if (format === "BC7")
    {
        if (!bptcExt) return null;
        return bptcExt.COMPRESSED_RGBA_BPTC_UNORM_EXT;
    }

    return null;
}

function tryCreateCompressedDdsTexture(dds, filter, wrap)
{
    const gl = cgl.gl;
    const s3tcExt = getS3tcExtension(gl);
    const bptcExt = getBptcExtension(gl);

    const internalFormat = getCompressedInternalFormat(s3tcExt, bptcExt, dds.format);
    if (!internalFormat)
    {
        let reason = "No suitable compressed texture extension available";
        if (dds.format === "BC7") reason = "BC7 requires EXT_texture_compression_bptc";
        else reason = "S3TC extension not available or format unsupported";
        return { "tex": null, "reason": reason };
    }

    try
    {
        const compressedTex = new CGL.Texture(cgl, {
            "filter": filter,
            "wrap": wrap
        });

        compressedTex.flip = false;
        compressedTex.width = dds.width;
        compressedTex.height = dds.height;

        gl.bindTexture(gl.TEXTURE_2D, compressedTex.tex);
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, internalFormat, dds.width, dds.height, 0, dds.compressedData);
        compressedTex._setFilter();
        gl.bindTexture(gl.TEXTURE_2D, null);

        return { "tex": compressedTex, "reason": null };
    }
    catch (e)
    {
        return { "tex": null, "reason": e && e.message ? e.message : "compressed upload failed" };
    }
}

function decodeDxt1(data, offset, width, height)
{
    const rgba = new Uint8Array(width * height * 4);
    const blocksWide = Math.ceil(width / 4);
    const blocksHigh = Math.ceil(height / 4);
    let ptr = offset;

    for (let by = 0; by < blocksHigh; by++)
    {
        for (let bx = 0; bx < blocksWide; bx++)
        {
            const c0 = data.getUint16(ptr, true);
            const c1 = data.getUint16(ptr + 2, true);
            const indices = data.getUint32(ptr + 4, true);
            ptr += 8;

            const col0 = decodeRgb565(c0);
            const col1 = decodeRgb565(c1);
            const colors = [
                [col0[0], col0[1], col0[2], 255],
                [col1[0], col1[1], col1[2], 255],
                null,
                null
            ];

            if (c0 > c1)
            {
                const c2 = colorLerp(col0, col1, 2, 1, 3);
                const c3 = colorLerp(col0, col1, 1, 2, 3);
                colors[2] = [c2[0], c2[1], c2[2], 255];
                colors[3] = [c3[0], c3[1], c3[2], 255];
            }
            else
            {
                const c2 = colorLerp(col0, col1, 1, 1, 2);
                colors[2] = [c2[0], c2[1], c2[2], 255];
                colors[3] = [0, 0, 0, 0];
            }

            for (let py = 0; py < 4; py++)
            {
                for (let px = 0; px < 4; px++)
                {
                    const x = bx * 4 + px;
                    const y = by * 4 + py;
                    if (x >= width || y >= height) continue;

                    const pi = py * 4 + px;
                    const ci = (indices >> (pi * 2)) & 0x03;
                    const color = colors[ci];
                    const out = (y * width + x) * 4;

                    rgba[out + 0] = color[0];
                    rgba[out + 1] = color[1];
                    rgba[out + 2] = color[2];
                    rgba[out + 3] = color[3];
                }
            }
        }
    }

    return rgba;
}

function decodeDxt3(data, offset, width, height)
{
    const rgba = new Uint8Array(width * height * 4);
    const blocksWide = Math.ceil(width / 4);
    const blocksHigh = Math.ceil(height / 4);
    let ptr = offset;

    for (let by = 0; by < blocksHigh; by++)
    {
        for (let bx = 0; bx < blocksWide; bx++)
        {
            const alphaBytesStart = ptr;
            ptr += 8;

            const c0 = data.getUint16(ptr, true);
            const c1 = data.getUint16(ptr + 2, true);
            const indices = data.getUint32(ptr + 4, true);
            ptr += 8;

            const col0 = decodeRgb565(c0);
            const col1 = decodeRgb565(c1);
            const c2 = colorLerp(col0, col1, 2, 1, 3);
            const c3 = colorLerp(col0, col1, 1, 2, 3);
            const colors = [
                [col0[0], col0[1], col0[2]],
                [col1[0], col1[1], col1[2]],
                [c2[0], c2[1], c2[2]],
                [c3[0], c3[1], c3[2]]
            ];

            for (let py = 0; py < 4; py++)
            {
                for (let px = 0; px < 4; px++)
                {
                    const x = bx * 4 + px;
                    const y = by * 4 + py;
                    if (x >= width || y >= height) continue;

                    const pi = py * 4 + px;
                    const ci = (indices >> (pi * 2)) & 0x03;
                    const alphaByte = data.getUint8(alphaBytesStart + (pi >> 1));
                    const alpha = ((pi & 1) === 0 ? (alphaByte & 0x0f) : (alphaByte >> 4)) * 17;
                    const color = colors[ci];

                    const out = (y * width + x) * 4;
                    rgba[out + 0] = color[0];
                    rgba[out + 1] = color[1];
                    rgba[out + 2] = color[2];
                    rgba[out + 3] = alpha;
                }
            }
        }
    }

    return rgba;
}

function decodeDxt5(data, offset, width, height)
{
    const rgba = new Uint8Array(width * height * 4);
    const blocksWide = Math.ceil(width / 4);
    const blocksHigh = Math.ceil(height / 4);
    let ptr = offset;

    for (let by = 0; by < blocksHigh; by++)
    {
        for (let bx = 0; bx < blocksWide; bx++)
        {
            const a0 = data.getUint8(ptr);
            const a1 = data.getUint8(ptr + 1);

            let alphaBits = 0n;
            for (let i = 0; i < 6; i++)
            {
                alphaBits |= BigInt(data.getUint8(ptr + 2 + i)) << BigInt(i * 8);
            }
            ptr += 8;

            const alphaTable = new Uint8Array(8);
            alphaTable[0] = a0;
            alphaTable[1] = a1;
            if (a0 > a1)
            {
                alphaTable[2] = Math.round((6 * a0 + 1 * a1) / 7);
                alphaTable[3] = Math.round((5 * a0 + 2 * a1) / 7);
                alphaTable[4] = Math.round((4 * a0 + 3 * a1) / 7);
                alphaTable[5] = Math.round((3 * a0 + 4 * a1) / 7);
                alphaTable[6] = Math.round((2 * a0 + 5 * a1) / 7);
                alphaTable[7] = Math.round((1 * a0 + 6 * a1) / 7);
            }
            else
            {
                alphaTable[2] = Math.round((4 * a0 + 1 * a1) / 5);
                alphaTable[3] = Math.round((3 * a0 + 2 * a1) / 5);
                alphaTable[4] = Math.round((2 * a0 + 3 * a1) / 5);
                alphaTable[5] = Math.round((1 * a0 + 4 * a1) / 5);
                alphaTable[6] = 0;
                alphaTable[7] = 255;
            }

            const c0 = data.getUint16(ptr, true);
            const c1 = data.getUint16(ptr + 2, true);
            const indices = data.getUint32(ptr + 4, true);
            ptr += 8;

            const col0 = decodeRgb565(c0);
            const col1 = decodeRgb565(c1);
            const c2 = colorLerp(col0, col1, 2, 1, 3);
            const c3 = colorLerp(col0, col1, 1, 2, 3);
            const colors = [
                [col0[0], col0[1], col0[2]],
                [col1[0], col1[1], col1[2]],
                [c2[0], c2[1], c2[2]],
                [c3[0], c3[1], c3[2]]
            ];

            for (let py = 0; py < 4; py++)
            {
                for (let px = 0; px < 4; px++)
                {
                    const x = bx * 4 + px;
                    const y = by * 4 + py;
                    if (x >= width || y >= height) continue;

                    const pi = py * 4 + px;
                    const ci = (indices >> (pi * 2)) & 0x03;
                    const ai = Number((alphaBits >> BigInt(pi * 3)) & 0x07n);

                    const out = (y * width + x) * 4;
                    rgba[out + 0] = colors[ci][0];
                    rgba[out + 1] = colors[ci][1];
                    rgba[out + 2] = colors[ci][2];
                    rgba[out + 3] = alphaTable[ai];
                }
            }
        }
    }

    return rgba;
}

function decodeDdsPixels(dds, arrayBuffer)
{
    if (dds.pixels) return dds.pixels;

    const data = new DataView(arrayBuffer);
    if (dds.format === "DXT1") return decodeDxt1(data, dds.dataOffset, dds.width, dds.height);
    if (dds.format === "DXT3") return decodeDxt3(data, dds.dataOffset, dds.width, dds.height);
    if (dds.format === "DXT5") return decodeDxt5(data, dds.dataOffset, dds.width, dds.height);

    if (dds.format === "BC7")
    {
        throw new Error("Cannot decode BC7 (DX10) on CPU. Enable high-speed DDS with EXT_texture_compression_bptc or convert the DDS to a supported format.");
    }

    throw new Error("Could not decode DDS pixel data");
}

function createDdsProfileFromData(data)
{
    if (data.byteLength < 128) throw new Error("DDS file too small");

    const magic = data.getUint32(0, true);
    if (magic !== DDS_MAGIC) throw new Error("Invalid DDS magic");

    const width = data.getUint32(16, true);
    const height = data.getUint32(12, true);
    if (!width || !height) throw new Error("Invalid DDS dimensions");

    const pfFlags = data.getUint32(80, true);
    const fourCC = data.getUint32(84, true);
    const rgbBits = data.getUint32(88, true);
    const rMask = data.getUint32(92, true);
    const gMask = data.getUint32(96, true);
    const bMask = data.getUint32(100, true);
    const aMask = data.getUint32(104, true);
    const mipMapCount = Math.max(1, data.getUint32(28, true) || 1);
    const caps2 = data.getUint32(112, true);

    let dataOffset = 128;
    let dxgiFormat = null;
    if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DX10)
    {
        dxgiFormat = data.getUint32(128, true);
        // DDS_HEADER_DXT10 is 20 bytes
        dataOffset = 128 + 20;

        const blocks = Math.ceil(width / 4) * Math.ceil(height / 4);

        if (dxgiFormat === DXGI_FORMAT_BC1_UNORM || dxgiFormat === DXGI_FORMAT_BC1_UNORM_SRGB)
        {
            format = "DXT1";
            isCompressedDxt = true;
            dataSize = blocks * 8;
        }
        else if (dxgiFormat === DXGI_FORMAT_BC2_UNORM)
        {
            format = "DXT3";
            isCompressedDxt = true;
            dataSize = blocks * 16;
        }
        else if (dxgiFormat === DXGI_FORMAT_BC3_UNORM)
        {
            format = "DXT5";
            isCompressedDxt = true;
            dataSize = blocks * 16;
        }
        else if (dxgiFormat === DXGI_FORMAT_R32G32B32A32_FLOAT)
        {
            format = "A32B32G32R32F";
            pixelFormat = CGL.Texture.PFORMATSTR_RGBA32F;
            dataSize = width * height * 16;
        }
        else if (dxgiFormat === DXGI_FORMAT_R16G16B16A16_FLOAT)
        {
            throw new Error("DDS R16G16B16A16F (DX10) is currently not supported by this op");
        }
        else if (dxgiFormat === DXGI_FORMAT_BC7_UNORM)
        {
            // BC7 blocks are 16 bytes per 4x4 block
            format = "BC7";
            isCompressedDxt = true;
            dataSize = blocks * 16;
        }
        else
        {
            throw new Error("Unsupported DXGI format in DX10 DDS: " + dxgiFormat);
        }
    }

    let format = "UNKNOWN";
    let pixelFormat = CGL.Texture.PFORMATSTR_RGBA8UB;
    let isCompressedDxt = false;
    let dataSize = 0;

    if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DXT1)
    {
        format = "DXT1";
        isCompressedDxt = true;
        dataSize = Math.ceil(width / 4) * Math.ceil(height / 4) * 8;
    }
    else if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DXT3)
    {
        format = "DXT3";
        isCompressedDxt = true;
        dataSize = Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
    }
    else if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DXT5)
    {
        format = "DXT5";
        isCompressedDxt = true;
        dataSize = Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
    }
    else if ((pfFlags & DDS_RGB) && rgbBits === 32)
    {
        format = "RGBA32";
        dataSize = width * height * 4;
    }
    else if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_A32B32G32R32F)
    {
        format = "A32B32G32R32F";
        pixelFormat = CGL.Texture.PFORMATSTR_RGBA32F;
        dataSize = width * height * 16;
    }
    else if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_A16B16G16R16F)
    {
        throw new Error("DDS A16B16G16R16F is currently not supported by this op");
    }
    else
    {
        const infoStr = "pfFlags=" + pfFlags + " fourCC=" + fourCC + "(" + fourCCToString(fourCC) + ") rgbBits=" + rgbBits;
        throw new Error("Unsupported DDS pixel format: " + infoStr + ". Supported: DXT1/3/5, 32bit RGBA, A32B32G32R32F, or DX10 with BC1/2/3/R32G32B32A32F.");
    }

    if (dataOffset + dataSize > data.byteLength) throw new Error("DDS data is truncated");

    return {
        "width": width,
        "height": height,
        "dataOffset": dataOffset,
        "dataSize": dataSize,
        "isCompressedDxt": isCompressedDxt,
        "format": format,
        "pixelFormat": pixelFormat,
        "fourCC": fourCC,
        "dxgiFormat": dxgiFormat,
        "pfFlags": pfFlags,
        "rgbBits": rgbBits,
        "rMask": rMask,
        "gMask": gMask,
        "bMask": bMask,
        "aMask": aMask,
        "mipMapCount": mipMapCount,
        "isCubemap": (caps2 & 0x00000200) !== 0
    };
}

function parseDdsWithProfile(arrayBuffer, profile, includeInfo)
{
    const data = new DataView(arrayBuffer);
    if (data.byteLength < 128) throw new Error("DDS file too small");

    const magic = data.getUint32(0, true);
    if (magic !== DDS_MAGIC) throw new Error("Invalid DDS magic");

    const width = data.getUint32(16, true);
    const height = data.getUint32(12, true);
    if (width !== profile.width || height !== profile.height)
    {
        throw new Error("DDS dimensions differ from reference profile");
    }

    if (profile.dataOffset + profile.dataSize > data.byteLength) throw new Error("DDS data is truncated");

    let pixels = null;
    let compressedData = null;

    if (profile.isCompressedDxt)
    {
        compressedData = new Uint8Array(arrayBuffer, profile.dataOffset, profile.dataSize);
    }
    else if (profile.format === "RGBA32")
    {
        const pixelCount = profile.width * profile.height;
        pixels = new Uint8Array(pixelCount * 4);
        for (let i = 0; i < pixelCount; i++)
        {
            const v = data.getUint32(profile.dataOffset + i * 4, true);
            const out = i * 4;
            pixels[out + 0] = unpackMask(v, profile.rMask);
            pixels[out + 1] = unpackMask(v, profile.gMask);
            pixels[out + 2] = unpackMask(v, profile.bMask);
            pixels[out + 3] = profile.aMask ? unpackMask(v, profile.aMask) : 255;
        }
    }
    else if (profile.format === "A32B32G32R32F")
    {
        const pixelCount = profile.width * profile.height;
        pixels = new Float32Array(pixelCount * 4);
        for (let i = 0; i < pixelCount; i++)
        {
            const base = profile.dataOffset + i * 16;
            const out = i * 4;

            pixels[out + 0] = data.getFloat32(base + 0, true);
            pixels[out + 1] = data.getFloat32(base + 4, true);
            pixels[out + 2] = data.getFloat32(base + 8, true);
            pixels[out + 3] = data.getFloat32(base + 12, true);
        }
    }
    else
    {
        throw new Error("Unsupported DDS profile format");
    }

    return {
        "width": profile.width,
        "height": profile.height,
        "pixels": pixels,
        "dataOffset": profile.dataOffset,
        "isCompressedDxt": profile.isCompressedDxt,
        "compressedData": compressedData,
        "format": profile.format,
        "pixelFormat": profile.pixelFormat,
        "info": includeInfo ? {
            "format": profile.format,
            "pixelFormat": profile.pixelFormat,
            "fourCC": profile.fourCC,
            "fourCCString": fourCCToString(profile.fourCC),
            "pfFlags": profile.pfFlags,
            "rgbBits": profile.rgbBits,
            "width": profile.width,
            "height": profile.height,
            "mipMapCount": profile.mipMapCount,
            "isCubemap": profile.isCubemap,
            "highSpeedEnabled": highSpeedDds.get(),
            "fastPathUsed": false,
            "fastPathReason": "Reference profile path"
        } : null
    };
}

function getReferenceDdsUrl()
{
    if (!referenceDds.get() || referenceDds.get() == "0") return null;

    let url = op.patch.getFilePath(String(referenceDds.get()));
    if (String(referenceDds.get()).indexOf("data:") == 0) url = referenceDds.get();
    return url;
}

function ensureDdsSequenceProfile()
{
    if (!sequenceOptimizeDds.get()) return Promise.resolve(null);

    const url = getReferenceDdsUrl();
    if (!url) return Promise.resolve(null);

    if (ddsSequenceProfile && ddsSequenceProfileUrl === url) return Promise.resolve(ddsSequenceProfile);
    if (ddsSequenceProfilePromise && ddsSequenceProfileUrl === url) return ddsSequenceProfilePromise;

    ddsSequenceProfile = null;
    ddsSequenceProfileUrl = url;
    ddsSequenceProfilePromise = fetch(url)
        .then((res) =>
        {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.arrayBuffer();
        })
        .then((arrayBuffer) =>
        {
            const profile = createDdsProfileFromData(new DataView(arrayBuffer));
            ddsSequenceProfile = profile;
            return profile;
        })
        .catch(() =>
        {
            ddsSequenceProfile = null;
            return null;
        })
        .finally(() =>
        {
            ddsSequenceProfilePromise = null;
        });

    return ddsSequenceProfilePromise;
}

function parseDds(arrayBuffer, includeInfo)
{
    const data = new DataView(arrayBuffer);
    if (data.byteLength < 128) throw new Error("DDS file too small");

    const magic = data.getUint32(0, true);
    if (magic !== DDS_MAGIC) throw new Error("Invalid DDS magic");

    const width = data.getUint32(16, true);
    const height = data.getUint32(12, true);

    if (!width || !height) throw new Error("Invalid DDS dimensions");

    const pfFlags = data.getUint32(80, true);
    const fourCC = data.getUint32(84, true);
    const rgbBits = data.getUint32(88, true);
    const rMask = data.getUint32(92, true);
    const gMask = data.getUint32(96, true);
    const bMask = data.getUint32(100, true);
    const aMask = data.getUint32(104, true);
    const mipMapCount = includeInfo ? Math.max(1, data.getUint32(28, true) || 1) : 1;
    const caps2 = includeInfo ? data.getUint32(112, true) : 0;

    let offset = 128;
    let dxgiFormat = null;
    if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DX10)
    {
        dxgiFormat = data.getUint32(128, true);
        offset = 128 + 20; // skip DDS_HEADER_DXT10
    }

    let pixels = null;
    let format = "UNKNOWN";
    let pixelFormat = CGL.Texture.PFORMATSTR_RGBA8UB;
    let isCompressedDxt = false;
    let compressedData = null;

    if ((pfFlags & DDS_FOURCC) && (fourCC === FOURCC_DXT1 || dxgiFormat === DXGI_FORMAT_BC1_UNORM || dxgiFormat === DXGI_FORMAT_BC1_UNORM_SRGB))
    {
        const blocks = Math.ceil(width / 4) * Math.ceil(height / 4);
        const dataSize = blocks * 8;
        if (offset + dataSize > data.byteLength) throw new Error("DDS DXT1 data is truncated");

        compressedData = new Uint8Array(arrayBuffer, offset, dataSize);
        format = "DXT1";
        isCompressedDxt = true;
    }
    else if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DXT3)
    {
        const blocks = Math.ceil(width / 4) * Math.ceil(height / 4);
        const dataSize = blocks * 16;
        if (offset + dataSize > data.byteLength) throw new Error("DDS DXT3 data is truncated");

        compressedData = new Uint8Array(arrayBuffer, offset, dataSize);
        format = "DXT3";
        isCompressedDxt = true;
    }
    else if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DXT5)
    {
        const blocks = Math.ceil(width / 4) * Math.ceil(height / 4);
        const dataSize = blocks * 16;
        if (offset + dataSize > data.byteLength) throw new Error("DDS DXT5 data is truncated");

        compressedData = new Uint8Array(arrayBuffer, offset, dataSize);
        format = "DXT5";
        isCompressedDxt = true;
    }
    else if (dxgiFormat === DXGI_FORMAT_BC2_UNORM)
    {
        const blocks = Math.ceil(width / 4) * Math.ceil(height / 4);
        const dataSize = blocks * 16;
        if (offset + dataSize > data.byteLength) throw new Error("DDS BC2 (DX10) data is truncated");

        compressedData = new Uint8Array(arrayBuffer, offset, dataSize);
        format = "DXT3";
        isCompressedDxt = true;
    }
    else if (dxgiFormat === DXGI_FORMAT_BC3_UNORM)
    {
        const blocks = Math.ceil(width / 4) * Math.ceil(height / 4);
        const dataSize = blocks * 16;
        if (offset + dataSize > data.byteLength) throw new Error("DDS BC3 (DX10) data is truncated");

        compressedData = new Uint8Array(arrayBuffer, offset, dataSize);
        format = "DXT5";
        isCompressedDxt = true;
    }
    else if (dxgiFormat === DXGI_FORMAT_BC7_UNORM)
    {
        const blocks = Math.ceil(width / 4) * Math.ceil(height / 4);
        const dataSize = blocks * 16;
        if (offset + dataSize > data.byteLength) throw new Error("DDS BC7 (DX10) data is truncated");

        compressedData = new Uint8Array(arrayBuffer, offset, dataSize);
        format = "BC7";
        isCompressedDxt = true;
    }
    else if (dxgiFormat === DXGI_FORMAT_R32G32B32A32_FLOAT)
    {
        const pixelCount = width * height;
        const rawOffset = offset;
        if (rawOffset + pixelCount * 16 > data.byteLength) throw new Error("DDS R32G32B32A32F (DX10) data is truncated");

        pixels = new Float32Array(pixelCount * 4);
        for (let i = 0; i < pixelCount; i++)
        {
            const base = rawOffset + i * 16;
            const out = i * 4;

            pixels[out + 0] = data.getFloat32(base + 0, true);
            pixels[out + 1] = data.getFloat32(base + 4, true);
            pixels[out + 2] = data.getFloat32(base + 8, true);
            pixels[out + 3] = data.getFloat32(base + 12, true);
        }
        format = "A32B32G32R32F";
        pixelFormat = CGL.Texture.PFORMATSTR_RGBA32F;
    }
    else if ((pfFlags & DDS_RGB) && rgbBits === 32)
    {
        const pixelCount = width * height;
        const rawOffset = offset;
        if (rawOffset + pixelCount * 4 > data.byteLength) throw new Error("DDS RGBA data is truncated");

        pixels = new Uint8Array(pixelCount * 4);
        for (let i = 0; i < pixelCount; i++)
        {
            const v = data.getUint32(rawOffset + i * 4, true);
            const out = i * 4;
            pixels[out + 0] = unpackMask(v, rMask);
            pixels[out + 1] = unpackMask(v, gMask);
            pixels[out + 2] = unpackMask(v, bMask);
            pixels[out + 3] = aMask ? unpackMask(v, aMask) : 255;
        }
        format = "RGBA32";
    }
    else if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_A32B32G32R32F)
    {
        const pixelCount = width * height;
        const rawOffset = offset;
        if (rawOffset + pixelCount * 16 > data.byteLength) throw new Error("DDS A32B32G32R32F data is truncated");

        pixels = new Float32Array(pixelCount * 4);
        for (let i = 0; i < pixelCount; i++)
        {
            const base = rawOffset + i * 16;
            const out = i * 4;

            pixels[out + 0] = data.getFloat32(base + 0, true);
            pixels[out + 1] = data.getFloat32(base + 4, true);
            pixels[out + 2] = data.getFloat32(base + 8, true);
            pixels[out + 3] = data.getFloat32(base + 12, true);
        }
        format = "A32B32G32R32F";
        pixelFormat = CGL.Texture.PFORMATSTR_RGBA32F;
    }
    else if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_A16B16G16R16F)
    {
        throw new Error("DDS A16B16G16R16F is currently not supported by this op");
    }
    else
    {
        const infoStr = "pfFlags=" + pfFlags + " fourCC=" + fourCC + "(" + fourCCToString(fourCC) + ") rgbBits=" + rgbBits + (typeof dxgiFormat !== 'undefined' && dxgiFormat !== null ? (" dxgi=" + dxgiFormat) : "");
        throw new Error("Unsupported DDS pixel format: " + infoStr + ". Supported: DXT1/3/5, 32bit RGBA, A32B32G32R32F, or DX10 with BC1/2/3/R32G32B32A32F.");
    }

    return {
        "width": width,
        "height": height,
        "pixels": pixels,
        "dataOffset": offset,
        "isCompressedDxt": isCompressedDxt,
        "compressedData": compressedData,
        "format": format,
        "pixelFormat": pixelFormat,
        "info": includeInfo ? {
            "format": format,
            "pixelFormat": pixelFormat,
            "fourCC": fourCC,
            "fourCCString": fourCCToString(fourCC),
            "dxgiFormat": dxgiFormat || null,
            "pfFlags": pfFlags,
            "rgbBits": rgbBits,
            "width": width,
            "height": height,
            "mipMapCount": mipMapCount,
            "isCubemap": (caps2 & 0x00000200) !== 0,
            "highSpeedEnabled": highSpeedDds.get(),
            "fastPathUsed": false,
            "fastPathReason": ""
        } : null
    };
}

function realReload(nocache)
{
    op.checkMainloopExists();
    if (!active.get()) return;
    if (loadingId)loadingId = finishPatchLoading(loadingId);

    loadingId = startPatchLoading(op.objName, filename.get());

    let url = op.patch.getFilePath(String(filename.get()));

    if (addCacheBust.get() || nocache === true) url = CABLES.cacheBust(url);

    if (String(filename.get()).indexOf("data:") == 0) url = filename.get();

    let needsRefresh = false;
    loadedFilename = filename.get();

    if ((filename.get() && filename.get().length > 1))
    {
        loaded.set(false);
        loading.set(true);

        const fileToLoad = filename.get();

        //op.setUiAttrib({ "extendTitle": CABLES.basename(url) });
        if (needsRefresh) op.refreshParams();

        runAssetLoadingTask(() =>
        {
            op.setUiError("urlerror", null);
            const isDdsFile = /\.dds($|\?)/i.test(url) || /\.dds$/i.test(String(fileToLoad));
            if (isDdsFile)
            {
                fetch(url)
                    .then((res) =>
                    {
                        if (!res.ok) throw new Error("HTTP " + res.status);
                        return res.arrayBuffer();
                    })
                    .then(async (arrayBuffer) =>
                    {
                        if (filename.get() != fileToLoad)
                        {
                            loadingId = finishPatchLoading(loadingId);
                            return;
                        }

                        if (tex)tex.delete();

                        const includeInfo = !highSpeedDds.get();
                        let dds = null;
                        if (sequenceOptimizeDds.get())
                        {
                            const profile = ddsSequenceProfile || await ensureDdsSequenceProfile();
                            if (profile) dds = parseDdsWithProfile(arrayBuffer, profile, includeInfo);
                        }

                        if (!dds) dds = parseDds(arrayBuffer, includeInfo);

                        if (dds.info) ddsInfoOut.setRef(dds.info);
                        else ddsInfoOut.set(null);
                        const ddsFilter = cgl_filter === CGL.Texture.FILTER_MIPMAP ? CGL.Texture.FILTER_LINEAR : cgl_filter;
                        let ddsTex = null;

                        if (highSpeedDds.get() && dds.isCompressedDxt)
                        {
                            const fastResult = tryCreateCompressedDdsTexture(dds, ddsFilter, cgl_wrap);
                            if (fastResult.tex)
                            {
                                ddsTex = fastResult.tex;
                                if (dds.info)
                                {
                                    dds.info.fastPathUsed = true;
                                    dds.info.fastPathReason = "Uploaded compressed DDS blocks directly";
                                }
                            }
                            else
                            {
                                if (dds.info)
                                {
                                    dds.info.fastPathUsed = false;
                                    dds.info.fastPathReason = fastResult.reason || "Fell back to CPU decode";
                                }
                            }
                        }

                        if (!ddsTex)
                        {
                            const pixels = decodeDdsPixels(dds, arrayBuffer);
                            ddsTex = new CGL.Texture(cgl, {
                                "filter": ddsFilter,
                                "wrap": cgl_wrap,
                                "pixelFormat": dds.pixelFormat
                            });

                            ddsTex.flip = flip.get();
                            ddsTex.initFromData(pixels, dds.width, dds.height, ddsFilter, cgl_wrap);

                            if (dds.info && !dds.info.fastPathReason)
                            {
                                dds.info.fastPathReason = dds.isCompressedDxt ? "Fast path disabled" : "Format uses direct pixel upload";
                            }
                        }

                        if (dds.info) ddsInfoOut.setRef(dds.info);

                        width.set(dds.width);
                        height.set(dds.height);
                        ratio.set(dds.width / dds.height);

                        tex = ddsTex;
                        textureOut.setRef(tex);

                        loading.set(false);
                        loaded.set(true);

                        if (inFreeMemory.get()) tex.image = null;

                        if (loadingId)
                        {
                            loadingId = finishPatchLoading(loadingId);
                        }
                        op.checkMainloopExists();
                    })
                    .catch((err) =>
                    {
                        if (filename.get() != fileToLoad)
                        {
                            loadingId = finishPatchLoading(loadingId);
                            return;
                        }

                        const t = CGL.Texture.getErrorTexture(cgl);
                                                            loadingId = finishPatchLoading(loadingId);
                        ddsInfoOut.set(null);
                        loading.set(false);

                        op.setUiError("urlerror", "could not load DDS texture: \"" + filename.get() + "\" (" + (err && err.message ? err.message : "unknown error") + ")", 2);
                        loadingId = finishPatchLoading(loadingId);
                    });

                op.checkMainloopExists();
                return;
            }

            ddsInfoOut.set(null);

            const loadOptions = {
                "anisotropic": cgl_aniso,
                "wrap": cgl_wrap,
                "filter": cgl_filter,
                "flip": flip.get(),
                "unpackAlpha": unpackAlpha.get(),
                "pixelFormat": getPixelFormat()
            };

            CGL.Texture.load(cgl, url, function (err, newTex)
            {
                if (filename.get() != fileToLoad)
                {
                    loadingId = finishPatchLoading(loadingId);
                    return;
                }

                if (tex)tex.delete();

                if (err)
                {
                    const t = CGL.Texture.getErrorTexture(cgl);
                    textureOut.setRef(t);

                    op.setUiError("urlerror", "could not load texture: \"" + filename.get() + "\"", 2);
                    loadingId = finishPatchLoading(loadingId);
                    return;
                }

                width.set(newTex.width);
                height.set(newTex.height);
                ratio.set(newTex.width / newTex.height);

                tex = newTex;
                textureOut.setRef(tex);

                loading.set(false);
                loaded.set(true);

                if (inFreeMemory.get()) tex.image = null;

                if (loadingId)
                {
                    loadingId = finishPatchLoading(loadingId);
                }
                op.checkMainloopExists();
            }, loadOptions);

            op.checkMainloopExists();
        });
    }
    else
    {
        setTempTexture();
        loadingId = finishPatchLoading(loadingId);
    }
}

function onFilterChange()
{
    if (tfilter.get() == "nearest") cgl_filter = CGL.Texture.FILTER_NEAREST;
    else if (tfilter.get() == "linear") cgl_filter = CGL.Texture.FILTER_LINEAR;
    else if (tfilter.get() == "mipmap") cgl_filter = CGL.Texture.FILTER_MIPMAP;
    else if (tfilter.get() == "Anisotropic") cgl_filter = CGL.Texture.FILTER_ANISOTROPIC;
    aniso.setUiAttribs({ "greyout": cgl_filter != CGL.Texture.FILTER_MIPMAP });

    cgl_aniso = parseFloat(aniso.get());

    reloadSoon();
}

function onWrapChange()
{
    if (wrap.get() == "repeat") cgl_wrap = CGL.Texture.WRAP_REPEAT;
    if (wrap.get() == "mirrored repeat") cgl_wrap = CGL.Texture.WRAP_MIRRORED_REPEAT;
    if (wrap.get() == "clamp to edge") cgl_wrap = CGL.Texture.WRAP_CLAMP_TO_EDGE;

    reloadSoon();
}

op.onFileChanged = function (fn)
{
    if (referenceDds.get() && referenceDds.get().indexOf(fn) > -1)
    {
        ddsSequenceProfile = null;
        ddsSequenceProfileUrl = null;
        ddsSequenceProfilePromise = null;
    }

    if (filename.get() && filename.get().indexOf(fn) > -1)
    {
        textureOut.setRef(CGL.Texture.getEmptyTexture(op.patch.cgl));
        textureOut.setRef(CGL.Texture.getTempTexture(cgl));
        realReload(true);
    }
};
