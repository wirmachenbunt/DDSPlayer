const
    filename = op.inUrl("KTX2 File", [".ktx2"]),
    tfilter = op.inSwitch("Filter", ["nearest", "linear", "mipmap"]),
    wrap = op.inValueSelect("Wrap", ["repeat", "mirrored repeat", "clamp to edge"], "clamp to edge"),
    aniso = op.inSwitch("Anisotropic", ["0", "1", "2", "4", "8", "16"], "0"),
    unpackAlpha = op.inValueBool("Pre Multiplied Alpha", false),
    active = op.inValueBool("Active", true),
    inFreeMemory = op.inBool("Save Memory", true),
    textureOut = op.outTexture("Texture"),
    addCacheBust = op.inBool("Add Cachebuster", false),
    inReload = op.inTriggerButton("Reload"),
    width = op.outNumber("Width"),
    height = op.outNumber("Height"),
    ratio = op.outNumber("Aspect Ratio"),
    transcodeTargetOut = typeof op.outString === "function" ? op.outString("Transcode Target") : op.outNumber("Transcode Target"),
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

const KTX2_IDENTIFIER = [0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A];
const TRANSCODE_TARGET_TO_INDEX = {
    "astc-4x4": 0,
    "bc7": 1,
    "etc2": 2,
    "bc3": 3,
    "pvrtc1": 4,
    "rgba8": 5
};

unpackAlpha.setUiAttribs({ "hidePort": true });
unpackAlpha.onChange =
    filename.onChange =
    addCacheBust.onChange = reloadSoon;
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
        width.set(CGL.Texture.getEmptyTexture(cgl).width);
        height.set(CGL.Texture.getEmptyTexture(cgl).height);
        setTranscodeTargetOutput("");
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

function setTranscodeTargetOutput(target)
{
    if (!transcodeTargetOut) return;

    if (typeof op.outString === "function")
    {
        transcodeTargetOut.set(target || "");
        return;
    }

    transcodeTargetOut.set(TRANSCODE_TARGET_TO_INDEX[target] ?? -1);
}

function isKtx2Buffer(arrayBuffer)
{
    if (!arrayBuffer || arrayBuffer.byteLength < 12) return false;
    const ident = new Uint8Array(arrayBuffer, 0, 12);
    for (let i = 0; i < 12; i++)
    {
        if (ident[i] !== KTX2_IDENTIFIER[i]) return false;
    }
    return true;
}

function parseKtx2Header(arrayBuffer)
{
    if (!isKtx2Buffer(arrayBuffer) || arrayBuffer.byteLength < 48) return null;

    const view = new DataView(arrayBuffer);
    const readU32 = (offset) => view.getUint32(offset, true);

    return {
        "vkFormat": readU32(12),
        "pixelWidth": readU32(20),
        "pixelHeight": readU32(24),
        "pixelDepth": readU32(28),
        "layerCount": readU32(32),
        "faceCount": readU32(36),
        "levelCount": readU32(40),
        "supercompressionScheme": readU32(44)
    };
}

function readU64LE(view, offset)
{
    if (typeof view.getBigUint64 === "function") return Number(view.getBigUint64(offset, true));
    const lo = view.getUint32(offset, true);
    const hi = view.getUint32(offset + 4, true);
    return hi * 4294967296 + lo;
}

function loadUncompressedRgba8SrgbKtx2(arrayBuffer, header, callback)
{
    if (!header || header.vkFormat !== 43 || header.supercompressionScheme !== 0)
    {
        callback(new Error("KTX2 uncompressed fallback supports only VK_FORMAT_R8G8B8A8_SRGB"));
        return;
    }

    if (header.pixelDepth > 1 || header.layerCount > 1 || header.faceCount > 1)
    {
        callback(new Error("KTX2 uncompressed fallback supports only 2D, non-array, non-cubemap textures"));
        return;
    }

    const levelCount = Math.max(header.levelCount || 1, 1);
    const levelIndexOffset = 80;
    const levelIndexLength = levelCount * 24;
    if (arrayBuffer.byteLength < levelIndexOffset + levelIndexLength)
    {
        callback(new Error("KTX2 level index is truncated"));
        return;
    }

    const view = new DataView(arrayBuffer);
    const level0Offset = readU64LE(view, levelIndexOffset);
    const level0Length = readU64LE(view, levelIndexOffset + 8);
    const expectedByteLength = header.pixelWidth * header.pixelHeight * 4;

    if (level0Length < expectedByteLength)
    {
        callback(new Error("KTX2 level payload is smaller than expected RGBA8 data"));
        return;
    }

    if (arrayBuffer.byteLength < level0Offset + expectedByteLength)
    {
        callback(new Error("KTX2 level payload exceeds file size"));
        return;
    }

    if (typeof document === "undefined")
    {
        callback(new Error("No DOM available for RGBA8 KTX2 fallback decode"));
        return;
    }

    const pixelBytes = new Uint8ClampedArray(arrayBuffer, level0Offset, expectedByteLength);
    const canvas = document.createElement("canvas");
    canvas.width = header.pixelWidth;
    canvas.height = header.pixelHeight;
    const ctx = canvas.getContext("2d");

    if (!ctx)
    {
        callback(new Error("Could not create 2D canvas context for KTX2 fallback decode"));
        return;
    }

    const imageData = new ImageData(pixelBytes, header.pixelWidth, header.pixelHeight);
    ctx.putImageData(imageData, 0, 0);

    canvas.toBlob((blob) =>
    {
        if (!blob)
        {
            callback(new Error("Failed to convert KTX2 RGBA8 payload to blob"));
            return;
        }

        const blobUrl = URL.createObjectURL(blob);
        CGL.Texture.load(cgl, blobUrl, function (err, newTex)
        {
            URL.revokeObjectURL(blobUrl);
            callback(err, newTex);
        }, {
            "anisotropic": cgl_aniso,
            "wrap": cgl_wrap,
            "flip": false,
            "unpackAlpha": unpackAlpha.get(),
            "pixelFormat": CGL.Texture.PFORMATSTR_SRGBA8,
            "filter": cgl_filter
        });
    }, "image/png");
}

function pickKtx2TranscodeTarget()
{
    const gl = cgl.gl;
    if (!gl || !gl.getExtension) return "rgba8";

    if (gl.getExtension("WEBGL_compressed_texture_astc")) return "astc-4x4";
    if (gl.getExtension("EXT_texture_compression_bptc")) return "bc7";
    if (gl.getExtension("WEBGL_compressed_texture_etc")) return "etc2";
    if (gl.getExtension("WEBGL_compressed_texture_s3tc")) return "bc3";
    if (gl.getExtension("WEBGL_compressed_texture_pvrtc") || gl.getExtension("WEBKIT_WEBGL_compressed_texture_pvrtc")) return "pvrtc1";

    return "rgba8";
}

function callTextureLoader(loader, useBuffer, source, callback, options)
{
    const signatures = useBuffer ?
        [
            () => loader(cgl, source, callback, options),
            () => loader(source, callback, options),
            () => loader(cgl, source, options, callback),
            () => loader(source, options, callback)
        ] :
        [
            () => loader(cgl, source, callback, options),
            () => loader(source, callback, options),
            () => loader(cgl, source, options, callback),
            () => loader(source, options, callback)
        ];

    let lastError = null;
    for (let i = 0; i < signatures.length; i++)
    {
        try
        {
            signatures[i]();
            return true;
        }
        catch (e)
        {
            lastError = e;
        }
    }

    if (lastError) callback(lastError);
    return false;
}

function loadKtx2Texture(url, callback)
{
    fetch(url)
        .then((response) =>
        {
            if (!response.ok) throw new Error("Could not fetch KTX2 file");
            return response.arrayBuffer();
        })
        .then((arrayBuffer) =>
        {
            if (!isKtx2Buffer(arrayBuffer))
            {
                callback(new Error("Invalid KTX2 container: missing KTX2 identifier"), null, "");
                return;
            }

            const header = parseKtx2Header(arrayBuffer);
            if (header && header.pixelDepth > 1)
            {
                callback(new Error("3D KTX2 textures are not supported by this op"), null, "");
                return;
            }

            if (header && header.vkFormat !== 0)
            {
                loadUncompressedRgba8SrgbKtx2(arrayBuffer, header, function (err, newTex)
                {
                    callback(err, newTex, "rgba8");
                });
                return;
            }

            const transcodeTarget = pickKtx2TranscodeTarget();
            const loadOptions = {
                "anisotropic": cgl_aniso,
                "wrap": cgl_wrap,
                "flip": false,
                "unpackAlpha": unpackAlpha.get(),
                "filter": cgl_filter,
                "transcodeTarget": transcodeTarget,
                "ktx2TranscodeTarget": transcodeTarget,
                "basisTranscodeTarget": transcodeTarget,
                "isKtx2": true
            };

            const loadKtx2Buffer = CGL.Texture.loadKTX2Buffer || CGL.Texture.loadKtx2Buffer || CGL.Texture.loadKTX2FromBuffer || CGL.Texture.loadKtx2FromBuffer;
            const loadKtx2Url = CGL.Texture.loadKTX2 || CGL.Texture.loadKtx2 || CGL.Texture.loadKTX;

            const onLoadDone = function (err, newTex)
            {
                callback(err, newTex, transcodeTarget);
            };

            if (loadKtx2Buffer)
            {
                if (callTextureLoader(loadKtx2Buffer, true, arrayBuffer, onLoadDone, loadOptions)) return;
                callback(new Error("KTX2 buffer loader could not be called with a supported signature"), null, transcodeTarget);
                return;
            }

            if (loadKtx2Url)
            {
                if (callTextureLoader(loadKtx2Url, false, url, onLoadDone, loadOptions)) return;
                callback(new Error("KTX2 url loader could not be called with a supported signature"), null, transcodeTarget);
                return;
            }

            callback(new Error("No KTX2 transcoder/loader available in this runtime"), null, transcodeTarget);
        })
        .catch((err) =>
        {
            callback(err, null, "");
        });
}

function realReload(nocache)
{
    op.checkMainloopExists();
    if (!active.get()) return;
    if (loadingId)loadingId = cgl.patch.loading.finished(loadingId);

    loadingId = cgl.patch.loading.start(op.objName, filename.get(), op);

    let url = op.patch.getFilePath(String(filename.get()));

    if (addCacheBust.get() || nocache === true) url = CABLES.cacheBust(url);

    if (String(filename.get()).indexOf("data:") == 0) url = filename.get();

    let needsRefresh = false;
    loadedFilename = filename.get();

    if ((filename.get() && filename.get().length > 1))
    {
        if (!String(filename.get()).toLowerCase().endsWith(".ktx2") && String(filename.get()).indexOf("data:") !== 0)
        {
            op.setUiError("urlerror", "please provide a .ktx2 texture", 2);
            setTempTexture();
            loading.set(false);
            loaded.set(false);
            setTranscodeTargetOutput("");
            loadingId = cgl.patch.loading.finished(loadingId);
            return;
        }

        loaded.set(false);
        loading.set(true);

        const fileToLoad = filename.get();

        op.setUiAttrib({ "extendTitle": CABLES.basename(url) });
        if (needsRefresh) op.refreshParams();

        cgl.patch.loading.addAssetLoadingTask(() =>
        {
            op.setUiError("urlerror", null);
            loadKtx2Texture(url, function (err, newTex, transcodeTarget)
            {
                if (filename.get() != fileToLoad)
                {
                    loadingId = cgl.patch.loading.finished(loadingId);
                    return;
                }

                if (tex)tex.delete();

                if (err)
                {
                    const t = CGL.Texture.getErrorTexture(cgl);
                    textureOut.setRef(t);
                    setTranscodeTargetOutput("");

                    const errMsg = (err && err.message) ? (": " + err.message) : "";
                    op.setUiError("urlerror", "could not load texture: \"" + filename.get() + "\"" + errMsg, 2);
                    loadingId = cgl.patch.loading.finished(loadingId);
                    return;
                }

                width.set(newTex.width);
                height.set(newTex.height);
                ratio.set(newTex.width / newTex.height);

                tex = newTex;
                textureOut.setRef(tex);
                setTranscodeTargetOutput(transcodeTarget || "");

                loading.set(false);
                loaded.set(true);

                if (inFreeMemory.get()) tex.image = null;

                if (loadingId)
                {
                    loadingId = cgl.patch.loading.finished(loadingId);
                }
                op.checkMainloopExists();
            });

            op.checkMainloopExists();
        });
    }
    else
    {
        setTempTexture();
        setTranscodeTargetOutput("");
        loadingId = cgl.patch.loading.finished(loadingId);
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
    if (filename.get() && filename.get().indexOf(fn) > -1)
    {
        textureOut.setRef(CGL.Texture.getEmptyTexture(op.patch.cgl));
        textureOut.setRef(CGL.Texture.getTempTexture(cgl));
        realReload(true);
    }
};
