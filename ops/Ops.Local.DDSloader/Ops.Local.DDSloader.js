const
    inTrigger = op.inTrigger("Trigger"),
    inDirectory = op.inString("Directory", ""),
    inFilenames = op.inArray("Filenames"),
    inPreloadFrames = op.inArray("Preload Frames"),
    inVisibleFrames = op.inArray("Visible Frame Indices"),
    tfilter = op.inSwitch("Filter", ["nearest", "linear", "mipmap"]),
    wrap = op.inValueSelect("Wrap", ["repeat", "mirrored repeat", "clamp to edge"], "clamp to edge"),
    flip = op.inValueBool("Flip", false),
    active = op.inValueBool("Active", true),
    outTrigger = op.outTrigger("Trigger Out"),
    texturesOut = op.outArray("Texture Out"),
    outWidth = op.outArray("Width"),
    outHeight = op.outArray("Height"),
    outFrameLoaded = op.outArray("Frame Loaded"),
    outLoadTime = op.outArray("Duration Load"),
    outSwapTime = op.outArray("Duration Swap"),
    outFrameCount = op.outNumber("Frame Count", 0),
    outPreloaded = op.outArray("Loaded"),
    outUncompressed = op.outBoolNum("Uncompressed", false),
    outFormat = op.outString("Format", "");

const cgl = op.patch.cgl;
const PFORMAT_RGBA8UB = CGL.Texture.PFORMATSTR_RGBA8UB;
const PFORMAT_RGBA32F = CGL.Texture.PFORMATSTR_RGBA32F;

let cgl_filter = CGL.Texture.FILTER_MIPMAP;
let cgl_wrap = CGL.Texture.WRAP_REPEAT;
let _cachedS3tc = undefined;  // cached WebGL extension
let _cachedBptc = undefined;  // cached WebGL extension

// ============================================================
// Architecture mirrors github.com/woeishi/VVVV.DX11.Player:
//
// Player.cs   -> preload(): keep existing frames, add new, dispose stale
// Frame.cs    -> Frame class: CPU-only async load, deferred GPU upload
// GPUDecoder  -> setSRV() + createTextureFromDds for lazy GPU upload
// MemoryPool  -> browser HTTP cache + ArrayBuffer transfer (zero-copy)
// ============================================================

const _frames = new Map();      // key (int) -> Frame (mirrors Player.frames)
let _requestedKeys = [];        // ordered preload keys (mirrors Player.requestedKeys)
let _needsPreload = false;      // dirty: preload list changed since last trigger
let _needsOutput = false;       // dirty: visible list or async load completed
let _needsClear = false;        // dirty: directory or filter/wrap changed

// ---- Texture pool (reusable GPU textures, mirrors VVVV SetBySRV reuse) ----
// One texture per visible slot. Re-upload DDS data into existing GL texture
// instead of creating/deleting textures per frame.
// Uses texStorage2D (WebGL2) for immutable allocation + compressedTexSubImage2D
// to avoid driver reallocation on every frame swap.
const _texPool = [];             // CGL.Texture[] — reusable pool
let _texPoolMeta = [];           // {url, width, height, internalFormat, immutable}[] per slot
let _hasTexStorage = undefined;  // cached: gl.texStorage2D availability

function getOrCreatePoolTexture(slot, dds)
{
    var tex = _texPool[slot];
    if (!tex)
    {
        var ddsFilter = cgl_filter === CGL.Texture.FILTER_MIPMAP ? CGL.Texture.FILTER_LINEAR : cgl_filter;
        tex = new CGL.Texture(cgl, {
            "filter": ddsFilter,
            "wrap": cgl_wrap,
            "pixelFormat": dds.pixelFormat
        });
        tex.flip = flip.get();
        _texPool[slot] = tex;
    }
    return tex;
}

function uploadToPoolTexture(slot, dds, frameUrl)
{
    var meta = _texPoolMeta[slot];

    // Skip re-upload if same content already in this slot
    if (meta && meta.url === frameUrl) return _texPool[slot];

    var gl = cgl.gl;
    if (_hasTexStorage === undefined) _hasTexStorage = typeof gl.texStorage2D === "function";

    if (dds.isCompressedDxt && dds.compressedData)
    {
        if (_cachedS3tc === undefined) _cachedS3tc = getS3tcExtension(gl);
        if (_cachedBptc === undefined) _cachedBptc = getBptcExtension(gl);
        var internalFormat = getCompressedInternalFormat(_cachedS3tc, _cachedBptc, dds.format);
        if (!internalFormat) return null;

        // Check if existing immutable texture matches dimensions + format
        var canSubImage = meta && meta.immutable &&
            meta.width === dds.width && meta.height === dds.height &&
            meta.internalFormat === internalFormat;

        if (!canSubImage)
        {
            // Dimensions or format changed — need a new texture
            if (_texPool[slot]) _texPool[slot].delete();
            _texPool[slot] = null;
            _texPoolMeta[slot] = null;
        }

        var tex = getOrCreatePoolTexture(slot, dds);
        tex.width = dds.width;
        tex.height = dds.height;
        gl.bindTexture(gl.TEXTURE_2D, tex.tex);

        if (_hasTexStorage && !canSubImage)
        {
            // First upload for this size/format: allocate immutable storage once
            gl.texStorage2D(gl.TEXTURE_2D, 1, internalFormat, dds.width, dds.height);
            gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, dds.width, dds.height, internalFormat, dds.compressedData);
            tex._setFilter();
            _texPoolMeta[slot] = { "url": frameUrl, "width": dds.width, "height": dds.height, "internalFormat": internalFormat, "immutable": true };
        }
        else if (_hasTexStorage && canSubImage)
        {
            // Same size/format: just sub-image update — no reallocation, no filter re-set
            gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, dds.width, dds.height, internalFormat, dds.compressedData);
            meta.url = frameUrl;
        }
        else
        {
            // WebGL1 fallback
            gl.compressedTexImage2D(gl.TEXTURE_2D, 0, internalFormat, dds.width, dds.height, 0, dds.compressedData);
            tex._setFilter();
            _texPoolMeta[slot] = { "url": frameUrl, "width": dds.width, "height": dds.height, "internalFormat": internalFormat, "immutable": false };
        }

        return tex;
    }

    var pixels = dds.pixels;
    if (!pixels) return null;

    var tex = getOrCreatePoolTexture(slot, dds);
    var ddsFilter = cgl_filter === CGL.Texture.FILTER_MIPMAP ? CGL.Texture.FILTER_LINEAR : cgl_filter;
    tex.flip = flip.get();
    tex.initFromData(pixels, dds.width, dds.height, ddsFilter, cgl_wrap);
    _texPoolMeta[slot] = { "url": frameUrl, "width": dds.width, "height": dds.height, "internalFormat": 0, "immutable": false };
    return tex;
}

function clearTexPool()
{
    for (var i = 0; i < _texPool.length; i++)
    {
        if (_texPool[i]) _texPool[i].delete();
    }
    _texPool.length = 0;
    _texPoolMeta.length = 0;
}

// ---- Frame (mirrors Frame.cs) ----

function Frame(url)
{
    this.url = url;
    this.loaded = false;
    this.disposed = false;
    this.ddsData = null;         // parsed DDS result (CPU-side only)
    this.loadTime = 0;
    this.swapTime = 0;
    this._abort = new AbortController();
    this._loadStart = 0;
}

// Mirrors Frame.LoadAsync() — fetch + fast-path header parse for compressed,
// worker only for uncompressed pixel decode
Frame.prototype.loadAsync = function ()
{
    var self = this;
    self._loadStart = performance.now();

    fetch(self.url, { signal: self._abort.signal })
        .then(function (res)
        {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.arrayBuffer();
        })
        .then(function (arrayBuffer)
        {
            if (self.disposed) return;

            // Fast path: parse header on main thread (reads ~128 bytes)
            var header = parseDdsHeader(arrayBuffer);

            if (header.isCompressedDxt)
            {
                // Compressed: compressedData is a zero-copy view into arrayBuffer
                // No worker needed — header parse is the only CPU work
                var dds = {
                    "width": header.width,
                    "height": header.height,
                    "pixels": null,
                    "dataOffset": header.dataOffset,
                    "isCompressedDxt": true,
                    "compressedData": new Uint8Array(arrayBuffer, header.dataOffset, header.dataSize),
                    "format": header.format,
                    "pixelFormat": PFORMAT_RGBA8UB
                };
                self.ddsData = dds;
                self.loaded = true;
                self.loadTime = performance.now() - self._loadStart;
                _needsOutput = true;
                return;
            }

            // Slow path: uncompressed formats need CPU pixel decode in worker
            return dispatchToWorker(arrayBuffer).then(function (dds)
            {
                if (!dds || self.disposed) return;
                dds.pixelFormat = dds.format === "A32B32G32R32F" ? PFORMAT_RGBA32F : PFORMAT_RGBA8UB;
                self.ddsData = dds;
                self.loaded = true;
                self.loadTime = performance.now() - self._loadStart;
                _needsOutput = true;
            });
        })
        .catch(function (err)
        {
            if (!self.disposed && err && err.name !== "AbortError")
                console.warn("[DDSloader] load failed:", self.url, err.message || err);
        });
};

// Mirrors Frame.SetSRV() — upload into reusable pool texture at given slot
Frame.prototype.setSRV = function (slot)
{
    if (!this.loaded || !this.ddsData) return null;

    var swapStart = performance.now();
    var tex = uploadToPoolTexture(slot, this.ddsData, this.url);
    this.swapTime = performance.now() - swapStart;

    return tex;
};

// Mirrors Frame.Dispose() — CPU data only, no GPU texture owned
Frame.prototype.dispose = function ()
{
    this.disposed = true;
    this._abort.abort();
    this.ddsData = null;
};

// ---- Trigger-driven evaluate (mirrors VVVV Evaluate per mainloop tick) ----

inTrigger.onTriggered = function ()
{
    if (!active.get())
    {
        outTrigger.trigger();
        return;
    }

    if (_needsClear)
    {
        _needsClear = false;
        clearAllFrames();
        _needsPreload = true;
    }

    if (_needsPreload)
    {
        _needsPreload = false;
        preload(inPreloadFrames.get());
        // preload() calls updateOutputs() internally
    }
    else if (_needsOutput)
    {
        updateOutputs();
    }
    _needsOutput = false;

    outTrigger.trigger();
};

// ---- Preload (mirrors Player.Preload) ----

function preload(indices)
{
    var filenames = inFilenames.get();
    var frameCount = (filenames && filenames.length) || 0;

    _requestedKeys.length = 0;

    if (!indices || !indices.length || !frameCount)
    {
        for (var frame of _frames.values()) frame.dispose();
        _frames.clear();
        updateOutputs();
        return;
    }

    var toDelete = new Set(_frames.keys());

    for (var i = 0; i < indices.length; i++)
    {
        var key = ((indices[i] % frameCount) + frameCount) % frameCount; // mirrors VMath.Zmod
        _requestedKeys.push(key);

        if (_frames.has(key))
        {
            toDelete.delete(key);
        }
        else
        {
            var url = resolveUrl(filenames[key]);
            var frame = new Frame(url);
            _frames.set(key, frame);
            frame.loadAsync();
        }
    }

    for (var d of toDelete)
    {
        _frames.get(d).dispose();
        _frames.delete(d);
    }

    updateOutputs();
}

// Mirrors Player[index] — index into requestedKeys with wrapping
function getFrame(index)
{
    if (!_requestedKeys.length) return null;
    var id = ((index % _requestedKeys.length) + _requestedKeys.length) % _requestedKeys.length;
    return _frames.get(_requestedKeys[id]) || null;
}

function clearAllFrames()
{
    for (var frame of _frames.values()) frame.dispose();
    _frames.clear();
    _requestedKeys.length = 0;
    clearTexPool();
}

function resolveUrl(name)
{
    const dir = String(inDirectory.get() || "");
    const sep = dir && !dir.endsWith("/") && !dir.endsWith("\\") ? "/" : "";
    return op.patch.getFilePath(dir + sep + String(name));
}

// ---- Worker pool (parallel DDS parsing — mirrors .NET ThreadPool) ----

let _workerPool = null;
let _workerBlobUrl = null;
const _workerQueue = [];
let _workerJobId = 0;
const _workerCallbacks = new Map();

function buildWorkerSource()
{
    const constants =
        "const DDS_MAGIC=" + DDS_MAGIC + ";" +
        "const DDS_FOURCC=" + DDS_FOURCC + ";" +
        "const DDS_RGB=" + DDS_RGB + ";" +
        "const FOURCC_DXT1=" + FOURCC_DXT1 + ";" +
        "const FOURCC_DXT3=" + FOURCC_DXT3 + ";" +
        "const FOURCC_DXT5=" + FOURCC_DXT5 + ";" +
        "const FOURCC_DX10=" + FOURCC_DX10 + ";" +
        "const FOURCC_A16B16G16R16F=" + FOURCC_A16B16G16R16F + ";" +
        "const FOURCC_A32B32G32R32F=" + FOURCC_A32B32G32R32F + ";" +
        "const DXGI_FORMAT_R32G32B32A32_FLOAT=" + DXGI_FORMAT_R32G32B32A32_FLOAT + ";" +
        "const DXGI_FORMAT_R16G16B16A16_FLOAT=" + DXGI_FORMAT_R16G16B16A16_FLOAT + ";" +
        "const DXGI_FORMAT_BC1_UNORM=" + DXGI_FORMAT_BC1_UNORM + ";" +
        "const DXGI_FORMAT_BC1_UNORM_SRGB=" + DXGI_FORMAT_BC1_UNORM_SRGB + ";" +
        "const DXGI_FORMAT_BC2_UNORM=" + DXGI_FORMAT_BC2_UNORM + ";" +
        "const DXGI_FORMAT_BC3_UNORM=" + DXGI_FORMAT_BC3_UNORM + ";" +
        "const DXGI_FORMAT_BC4_UNORM=" + DXGI_FORMAT_BC4_UNORM + ";" +
        "const DXGI_FORMAT_BC5_UNORM=" + DXGI_FORMAT_BC5_UNORM + ";" +
        "const DXGI_FORMAT_BC6H_UF16=" + DXGI_FORMAT_BC6H_UF16 + ";" +
        "const DXGI_FORMAT_BC7_UNORM=" + DXGI_FORMAT_BC7_UNORM + ";" +
        "const PFORMAT_RGBA8UB=" + JSON.stringify(PFORMAT_RGBA8UB) + ";" +
        "const PFORMAT_RGBA32F=" + JSON.stringify(PFORMAT_RGBA32F) + ";";

    const fns = [
        fourCCToString, decodeRgb565, colorLerp, unpackMask,
        decodeDxt1, decodeDxt3, decodeDxt5, decodeDdsPixels,
        parseDds
    ].map(function (fn) { return fn.toString(); }).join("\n");

    const handler =
        "self.onmessage=function(e){" +
        "var m=e.data,id=m.id;" +
        "try{" +
        "var dds=parseDds(m.arrayBuffer);" +
        "if(dds.compressedData){" +
        "var c=new Uint8Array(dds.compressedData.length);" +
        "c.set(dds.compressedData);" +
        "dds.compressedData=c;}" +
        "var t=[];" +
        "if(dds.pixels&&dds.pixels.buffer)t.push(dds.pixels.buffer);" +
        "if(dds.compressedData&&dds.compressedData.buffer)t.push(dds.compressedData.buffer);" +
        "self.postMessage({id:id,result:{" +
        "width:dds.width,height:dds.height,pixels:dds.pixels," +
        "dataOffset:dds.dataOffset,isCompressedDxt:dds.isCompressedDxt," +
        "compressedData:dds.compressedData,format:dds.format,pixelFormat:dds.pixelFormat}},t);" +
        "}catch(err){" +
        "self.postMessage({id:id,error:err.message||String(err)});}" +
        "};";

    return constants + "\n" + fns + "\n" + handler;
}

function createWorker()
{
    const w = new Worker(_workerBlobUrl);
    w._busy = false;
    w._jobId = 0;
    w.onmessage = function (e) { onWorkerMessage(w, e); };
    w.onerror = function (err) { onWorkerError(w, err); };
    return w;
}

function initWorkerPool()
{
    if (_workerPool) return;
    const poolSize = Math.min(
        (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4, 8
    );
    const src = buildWorkerSource();
    const blob = new Blob([src], { "type": "application/javascript" });
    _workerBlobUrl = URL.createObjectURL(blob);
    _workerPool = [];
    for (let i = 0; i < poolSize; i++)
        _workerPool.push(createWorker());
}

function terminateWorkerPool()
{
    if (_workerPool)
    {
        for (let i = 0; i < _workerPool.length; i++) _workerPool[i].terminate();
        _workerPool = null;
    }
    if (_workerBlobUrl) { URL.revokeObjectURL(_workerBlobUrl); _workerBlobUrl = null; }
    _workerQueue.length = 0;
    _workerCallbacks.forEach(function (cb) { cb.reject(new Error("terminated")); });
    _workerCallbacks.clear();
}

function dispatchToWorker(arrayBuffer)
{
    initWorkerPool();
    return new Promise(function (resolve, reject)
    {
        const id = ++_workerJobId;
        _workerCallbacks.set(id, { "resolve": resolve, "reject": reject });
        const job = { "id": id, "arrayBuffer": arrayBuffer };
        const idle = _workerPool.find(function (w) { return !w._busy; });
        if (idle)
        {
            idle._busy = true;
            idle._jobId = id;
            idle.postMessage(job, [arrayBuffer]);
        }
        else
        {
            _workerQueue.push(job);
        }
    });
}

function onWorkerMessage(worker, e)
{
    worker._busy = false;
    worker._jobId = 0;
    const data = e.data;
    const cb = _workerCallbacks.get(data.id);
    if (cb)
    {
        _workerCallbacks.delete(data.id);
        if (data.error) cb.reject(new Error(data.error));
        else cb.resolve(data.result);
    }
    if (_workerQueue.length > 0)
    {
        const next = _workerQueue.shift();
        worker._busy = true;
        worker._jobId = next.id;
        worker.postMessage(next, [next.arrayBuffer]);
    }
}

function onWorkerError(worker, err)
{
    const jobId = worker._jobId;
    worker._busy = false;
    worker._jobId = 0;
    if (jobId)
    {
        const cb = _workerCallbacks.get(jobId);
        if (cb) { _workerCallbacks.delete(jobId); cb.reject(new Error(String(err && err.message || err))); }
    }
    if (_workerQueue.length > 0)
    {
        const next = _workerQueue.shift();
        worker._busy = true;
        worker._jobId = next.id;
        worker.postMessage(next, [next.arrayBuffer]);
    }
}

// ---- GPU upload helpers ----

// ---- Output (mirrors PlayerDX11TextureNode.Update) ----

function updateOutputs()
{
    var visibleIndices = inVisibleFrames.get();
    var visCount = (visibleIndices && visibleIndices.length) || 0;

    // Shrink texture pool if visible count decreased
    while (_texPool.length > visCount)
    {
        var old = _texPool.pop();
        if (old) old.delete();
        _texPoolMeta.pop();
    }

    // --- Per-visible-frame outputs (mirrors Update GPU pass) ---
    var texArr = [];
    var widthArr = [];
    var heightArr = [];
    var frameLoadedArr = [];
    var loadTimeArr = [];
    var swapTimeArr = [];
    var lastGoodTex = null;

    for (var i = 0; i < visCount; i++)
    {
        var frame = getFrame(visibleIndices[i]);

        if (frame && frame.loaded)
        {
            var tex = frame.setSRV(i);
            if (tex)
            {
                lastGoodTex = tex;
                texArr.push(tex);
                widthArr.push(frame.ddsData ? frame.ddsData.width : 0);
                heightArr.push(frame.ddsData ? frame.ddsData.height : 0);
                frameLoadedArr.push(true);
                loadTimeArr.push(frame.loadTime);
                swapTimeArr.push(frame.swapTime);
                continue;
            }
        }

        // hold-frame: show last valid pool texture for this slot
        texArr.push(lastGoodTex || (_texPool[i] || null));
        widthArr.push(0);
        heightArr.push(0);
        frameLoadedArr.push(false);
        loadTimeArr.push(0);
        swapTimeArr.push(0);
    }

    texturesOut.set(visCount ? texArr : null);
    outWidth.set(widthArr);
    outHeight.set(heightArr);
    outFrameLoaded.set(frameLoadedArr);
    outLoadTime.set(loadTimeArr);
    outSwapTime.set(swapTimeArr);

    // --- Uncompressed flag (from first visible loaded frame) ---
    var anyUncompressed = false;
    for (var u = 0; u < visCount; u++)
    {
        var uf = getFrame(visibleIndices[u]);
        if (uf && uf.loaded && uf.ddsData)
        {
            anyUncompressed = !uf.ddsData.isCompressedDxt;
            break;
        }
    }
    outUncompressed.set(anyUncompressed);

    // --- Per-preload-frame outputs ---
    var preloadedArr = [];
    for (var k = 0; k < _requestedKeys.length; k++)
    {
        var pf = _frames.get(_requestedKeys[k]);
        preloadedArr.push(pf ? pf.loaded : false);
    }
    outPreloaded.set(preloadedArr);

    // --- Frame count ---
    var filenames = inFilenames.get();
    outFrameCount.set((filenames && filenames.length) || 0);
}

// ---- Event handlers (set dirty flags, evaluated on next trigger) ----

inFilenames.onChange = function ()
{
    var filenames = inFilenames.get();
    outFrameCount.set((filenames && filenames.length) || 0);
    _needsPreload = true;
};

inPreloadFrames.onChange = function ()
{
    _needsPreload = true;
};

inVisibleFrames.onChange = function ()
{
    _needsOutput = true;
};

inDirectory.onChange = function ()
{
    _needsClear = true;
    _needsPreload = true;
    probeFirstFrameFormat();
};

function probeFirstFrameFormat()
{
    var dir = inDirectory.get();
    var filenames = inFilenames.get();
    if (!dir || !filenames || !filenames.length) { outFormat.set(""); return; }

    var url = dir + filenames[0];
    fetch(url).then(function (res)
    {
        if (!res.ok) throw new Error("HTTP " + res.status);
        // Only need the header — read first 148 bytes (128 standard + 20 DX10)
        var reader = res.body.getReader();
        var chunks = [];
        var total = 0;
        function pump()
        {
            return reader.read().then(function (result)
            {
                if (result.done) return concatChunks();
                chunks.push(result.value);
                total += result.value.byteLength;
                if (total >= 148) { reader.cancel(); return concatChunks(); }
                return pump();
            });
        }
        function concatChunks()
        {
            var buf = new Uint8Array(total);
            var off = 0;
            for (var i = 0; i < chunks.length; i++) { buf.set(chunks[i], off); off += chunks[i].byteLength; }
            return buf.buffer;
        }
        return pump();
    })
    .then(function (arrayBuffer)
    {
        if (!arrayBuffer) return;
        var header = parseDdsHeader(arrayBuffer);
        outFormat.set(header.format || "UNKNOWN");
    })
    .catch(function () { outFormat.set(""); });
}

tfilter.onChange = onFilterChange;
wrap.onChange = onWrapChange;

tfilter.set("mipmap");
wrap.set("repeat");

active.onChange = function ()
{
    if (!active.get())
    {
        clearAllFrames();
        texturesOut.set(null);
    }
    else
    {
        _needsPreload = true;
    }
};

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

// Fast header-only parse — reads ~128 bytes, no pixel decode, no data copy.
// Returns { width, height, dataOffset, dataSize, isCompressedDxt, format } or throws.
function parseDdsHeader(arrayBuffer)
{
    var data = new DataView(arrayBuffer);
    if (data.byteLength < 128) throw new Error("DDS file too small");

    var magic = data.getUint32(0, true);
    if (magic !== DDS_MAGIC) throw new Error("Invalid DDS magic");

    var width = data.getUint32(16, true);
    var height = data.getUint32(12, true);
    if (!width || !height) throw new Error("Invalid DDS dimensions");

    var pfFlags = data.getUint32(80, true);
    var fourCC = data.getUint32(84, true);
    var rgbBits = data.getUint32(88, true);

    var offset = 128;
    var dxgiFormat = null;
    if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DX10)
    {
        dxgiFormat = data.getUint32(128, true);
        offset = 148;
    }

    var blocks = Math.ceil(width / 4) * Math.ceil(height / 4);

    // Compressed formats — fast path
    if ((pfFlags & DDS_FOURCC) && (fourCC === FOURCC_DXT1 || dxgiFormat === DXGI_FORMAT_BC1_UNORM || dxgiFormat === DXGI_FORMAT_BC1_UNORM_SRGB))
        return { "width": width, "height": height, "dataOffset": offset, "dataSize": blocks * 8, "isCompressedDxt": true, "format": "DXT1" };
    if ((pfFlags & DDS_FOURCC) && (fourCC === FOURCC_DXT3 || dxgiFormat === DXGI_FORMAT_BC2_UNORM))
        return { "width": width, "height": height, "dataOffset": offset, "dataSize": blocks * 16, "isCompressedDxt": true, "format": "DXT3" };
    if ((pfFlags & DDS_FOURCC) && (fourCC === FOURCC_DXT5 || dxgiFormat === DXGI_FORMAT_BC3_UNORM))
        return { "width": width, "height": height, "dataOffset": offset, "dataSize": blocks * 16, "isCompressedDxt": true, "format": "DXT5" };
    if (dxgiFormat === DXGI_FORMAT_BC7_UNORM)
        return { "width": width, "height": height, "dataOffset": offset, "dataSize": blocks * 16, "isCompressedDxt": true, "format": "BC7" };

    // Uncompressed formats — need worker decode
    if ((pfFlags & DDS_RGB) && rgbBits === 32)
        return { "width": width, "height": height, "dataOffset": offset, "dataSize": width * height * 4, "isCompressedDxt": false, "format": "RGBA32" };
    if ((pfFlags & DDS_FOURCC) && (fourCC === FOURCC_A32B32G32R32F || dxgiFormat === DXGI_FORMAT_R32G32B32A32_FLOAT))
        return { "width": width, "height": height, "dataOffset": offset, "dataSize": width * height * 16, "isCompressedDxt": false, "format": "A32B32G32R32F" };

    return { "width": width, "height": height, "dataOffset": offset, "dataSize": 0, "isCompressedDxt": false, "format": "UNKNOWN" };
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

function parseDds(arrayBuffer)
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

    let offset = 128;
    let dxgiFormat = null;
    if ((pfFlags & DDS_FOURCC) && fourCC === FOURCC_DX10)
    {
        dxgiFormat = data.getUint32(128, true);
        offset = 128 + 20; // skip DDS_HEADER_DXT10
    }

    let pixels = null;
    let format = "UNKNOWN";
    let pixelFormat = PFORMAT_RGBA8UB;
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
        pixelFormat = PFORMAT_RGBA32F;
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
        pixelFormat = PFORMAT_RGBA32F;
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
        "pixelFormat": pixelFormat
    };
}

function onFilterChange()
{
    if (tfilter.get() == "nearest") cgl_filter = CGL.Texture.FILTER_NEAREST;
    else if (tfilter.get() == "linear") cgl_filter = CGL.Texture.FILTER_LINEAR;
    else if (tfilter.get() == "mipmap") cgl_filter = CGL.Texture.FILTER_MIPMAP;

    _needsClear = true;
    _needsPreload = true;
}

function onWrapChange()
{
    if (wrap.get() == "repeat") cgl_wrap = CGL.Texture.WRAP_REPEAT;
    if (wrap.get() == "mirrored repeat") cgl_wrap = CGL.Texture.WRAP_MIRRORED_REPEAT;
    if (wrap.get() == "clamp to edge") cgl_wrap = CGL.Texture.WRAP_CLAMP_TO_EDGE;

    _needsClear = true;
    _needsPreload = true;
}

op.onDelete = function ()
{
    clearAllFrames();
    terminateWorkerPool();
};
