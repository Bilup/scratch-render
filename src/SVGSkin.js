const twgl = require('twgl.js');

const Skin = require('./Skin');
const {loadSvgString, serializeSvgToString} = require('@bilup/scratch-svg-renderer');
const ShaderManager = require('./ShaderManager');

/**
 * All scaled renderings of the SVG are stored in an array. The 1.0 scale of
 * the SVG is stored at the 8th index. The smallest possible 1 / 256 scale
 * rendering is stored at the 0th index.
 * @const {number}
 */
const INDEX_OFFSET = 8;

/**
 * Whether the expensive half of setSVG -- serializing the SVG with its fonts
 * inlined, and starting the bitmap load -- is deferred until this skin's texture
 * is first requested.
 *
 * Loading a project creates a skin for every costume it has, but only the
 * costumes that are actually drawn are ever asked for a texture, and the
 * serialization is by far the most expensive part of setSVG: the fonts an SVG
 * uses are embedded into it as base64, so a text costume of a few hundred bytes
 * turns into a string of a few hundred kilobytes. Measured on one real project
 * (437 costume skins over 347 unique SVGs, a single sprite holding 215 of them),
 * only 21 skins were on screen once loading finished, so almost all of that work
 * was being paid for costumes nobody had asked to see yet.
 *
 * Set to false to restore the previous eager behaviour.
 * @const {boolean}
 */
const DEFER_SVG_MATERIALIZATION = true;

class SVGSkin extends Skin {
    /**
     * Create a new SVG skin.
     * @param {!int} id - The ID for this Skin.
     * @param {!RenderWebGL} renderer - The renderer which will use this skin.
     * @constructor
     * @extends Skin
     */
    constructor (id, renderer) {
        super(id, renderer);

        /**
         * The <img> this skin loads its serialized SVG into. Internal code uses
         * this field directly -- reading the `_svgImage` accessor below starts the
         * deferred work, which is exactly what the deferral exists to avoid.
         * @type {HTMLImageElement}
         */
        this._svgImageElement = document.createElement('img');

        /** @type {boolean} */
        this._svgImageLoaded = false;

        /** @type {Array<number>} */
        this._size = [0, 0];

        /** @type {HTMLCanvasElement} */
        this._canvas = document.createElement('canvas');

        /** @type {CanvasRenderingContext2D} */
        this._context = this._canvas.getContext('2d');

        /** @type {Array<WebGLTexture>} */
        this._scaledMIPs = [];

        /** @type {number} */
        this._largestMIPScale = 0;

        /**
        * Ratio of the size of the SVG and the max size of the WebGL texture
        * @type {Number}
        */
        this._maxTextureScale = 1;

        /**
         * The parsed SVG and the metrics taken from it, waiting to be turned into
         * an image by _materializeSVG(). The `svgTag` is released as soon as it has
         * been serialized, so this holds onto very little for skins that are never
         * drawn.
         * @type {?object}
         */
        this._pendingSVG = null;

        /**
         * Whether _materializeSVG() has already started work for the current
         * _pendingSVG, so that a second call does not start a second load.
         * @type {boolean}
         */
        this._pendingSVGStarted = false;
    }

    /**
     * The <img> holding this skin's serialized SVG, materialized on demand.
     *
     * setSVG() normally defers the expensive half of its work -- serializing the
     * SVG with its fonts inlined, and starting the image load -- until the skin is
     * first drawn, so `src` is empty for every costume nothing is showing. Code
     * outside this class cannot know about that deferral: the Mouse Cursor
     * extension, for example, reads `skin._svgImage.src` to turn the current
     * costume into a CSS cursor, and an empty `src` becomes an invisible cursor
     * for every costume that has not been drawn yet -- hidden sprites, and
     * costumes switched to in the same tick.
     *
     * Reading this accessor therefore materializes the pending SVG first. The
     * work is still paid at most once per setSVG(), just by whoever asks first:
     * the renderer's first draw, or an extension looking at the skin.
     * @type {HTMLImageElement}
     */
    get _svgImage () {
        this._materializeSVG();
        return this._svgImageElement;
    }

    /**
     * Dispose of this object. Do not use it after calling this method.
     */
    dispose () {
        // Drop any deferred work; this skin is not going to be drawn again.
        this._pendingSVG = null;
        this.resetMIPs();
        super.dispose();
    }

    /**
     * @return {Array<number>} the natural size, in Scratch units, of this skin.
     */
    get size () {
        return [this._size[0], this._size[1]];
    }

    useNearest (scale, drawable) {
        // If the effect bits for mosaic, pixelate, whirl, or fisheye are set, use linear
        if ((drawable.enabledEffects & (
            ShaderManager.EFFECT_INFO.fisheye.mask |
            ShaderManager.EFFECT_INFO.whirl.mask |
            ShaderManager.EFFECT_INFO.pixelate.mask |
            ShaderManager.EFFECT_INFO.mosaic.mask
        )) !== 0) {
            return false;
        }

        // We can't use nearest neighbor unless we are a multiple of 90 rotation
        if (drawable._direction % 90 !== 0) {
            return false;
        }

        // Because SVG skins' bounding boxes are currently not pixel-aligned, the idea here is to hide blurriness
        // by using nearest-neighbor scaling if one screen-space pixel is "close enough" to one texture pixel.
        // If the scale of the skin is very close to 100 (0.99999 variance is okay I guess)
        // TODO: Make this check more precise. We should use nearest if there's less than one pixel's difference
        // between the screen-space and texture-space sizes of the skin. Mipmaps make this harder because there are
        // multiple textures (and hence multiple texture spaces) and we need to know which one to choose.
        if (Math.abs(scale[0]) > 99 && Math.abs(scale[0]) < 101 &&
            Math.abs(scale[1]) > 99 && Math.abs(scale[1]) < 101) {
            return true;
        }
        return false;
    }

    /**
     * Create a MIP for a given scale.
     * @param {number} scale - The relative size of the MIP
     * @return {SVGMIP} An object that handles creating and updating SVG textures.
     */
    createMIP (scale) {
        const isLargestMIP = this._largestMIPScale < scale;
        // TW: Silhouette will lazily read image data from our <canvas>. However, this canvas is shared
        // between the Skin and Silhouette so changing it here can mess up Silhouette. To prevent that,
        // we will force the silhouette to synchronously read the image data before we mutate the
        // canvas, unless the new MIP is the largest MIP, in which case doing so is unnecessary as we
        // will update the silhouette later anyways.
        if (!isLargestMIP) {
            this._silhouette.unlazy();
        }

        const [width, height] = this._size;
        this._canvas.width = width * scale;
        this._canvas.height = height * scale;
        if (
            this._canvas.width <= 0 ||
            this._canvas.height <= 0 ||
            // Even if the canvas at the current scale has a nonzero size, the image's dimensions are floored
            // pre-scaling; e.g. if an image has a width of 0.4 and is being rendered at 3x scale, the canvas will have
            // a width of 1, but the image's width will be rounded down to 0 on some browsers (Firefox) prior to being
            // drawn at that scale, resulting in an IndexSizeError if we attempt to draw it.
            this._svgImageElement.naturalWidth <= 0 ||
            this._svgImageElement.naturalHeight <= 0
        ) return super.getTexture();
        this._context.clearRect(0, 0, this._canvas.width, this._canvas.height);
        this._context.setTransform(scale, 0, 0, scale, 0, 0);
        this._context.drawImage(this._svgImageElement, 0, 0);

        // TW: Reading image data from <canvas> is very slow and causes animations to stutter,
        // so we just use the canvas directly instead.
        const textureData = this._canvas;

        const textureOptions = {
            auto: false,
            wrap: this._renderer.gl.CLAMP_TO_EDGE,
            src: textureData,
            premultiplyAlpha: true
        };

        const mip = twgl.createTexture(this._renderer.gl, textureOptions);
        // createTexture binds the new texture to the active texture unit without
        // going through the renderer, and MIPs are created lazily during a draw,
        // so the renderer's record of what is bound is now stale.
        this._renderer._invalidateBoundTexture();

        // Check if this is the largest MIP created so far. Currently, silhouettes only get scaled up.
        if (isLargestMIP) {
            // Sample the silhouette from a reduced copy, for the same reason
            // bitmap costumes do: the buffer is a second width * height * 4 bytes
            // and 256 texels across is already finer than any touching? answer
            // needs. See MAX_SILHOUETTE_DIMENSION in Skin.js.
            this._silhouette.update(Skin._silhouetteSource(textureData));
            this._largestMIPScale = scale;
        }

        return mip;
    }

    updateSilhouette (scale = [100, 100]) {
        // Ensure a silhouette exists.
        this.getTexture(scale);
        this._silhouette.unlazy();
    }

    /**
     * @param {Array<number>} scale - The scaling factors to be used, each in the [0,100] range.
     * @return {WebGLTexture} The GL texture representation of this skin when drawing at the given scale.
     */
    getTexture (scale) {
        // A skin gets created for every costume a project has, but this is the
        // first point at which we know a costume is actually going to be drawn,
        // so this is where the expensive part of setSVG() is paid for. Costumes
        // that are never drawn never pay for it at all.
        this._materializeSVG();

        // The texture only ever gets uniform scale. Take the larger of the two axes.
        const scaleMax = scale ? Math.max(Math.abs(scale[0]), Math.abs(scale[1])) : 100;
        const requestedScale = Math.min(scaleMax / 100, this._maxTextureScale);

        // Math.ceil(Math.log2(scale)) means we use the "1x" texture at (0.5, 1] scale,
        // the "2x" texture at (1, 2] scale, the "4x" texture at (2, 4] scale, etc.
        // This means that one texture pixel will always be between 0.5x and 1x the size of one rendered pixel,
        // but never bigger than one rendered pixel--this prevents blurriness from blowing up the texture too much.
        const mipLevel = Math.max(Math.ceil(Math.log2(requestedScale)) + INDEX_OFFSET, 0);
        // Can't use bitwise stuff here because we need to handle negative exponents
        const mipScale = Math.pow(2, mipLevel - INDEX_OFFSET);

        if (this._svgImageLoaded && !this._scaledMIPs[mipLevel]) {
            const mip = this.createMIP(mipScale);
            // createMIP() gives up on an image that is too small to draw -- it
            // returns the skin's shared empty texture rather than a texture of
            // its own. Caching that would put the shared texture in _scaledMIPs,
            // where resetMIPs() would delete it and leave every later fallback
            // of this skin pointing at a dead GL texture.
            if (mip !== super.getTexture()) {
                this._scaledMIPs[mipLevel] = mip;
            }
        }

        return this._scaledMIPs[mipLevel] || super.getTexture();
    }

    /**
     * Do a hard reset of the existing MIPs by deleting them.
     */
    resetMIPs () {
        this._scaledMIPs.forEach(oldMIP => this._renderer.gl.deleteTexture(oldMIP));
        this._scaledMIPs.length = 0;
        this._largestMIPScale = 0;
    }

    /**
     * Set the contents of this skin to a snapshot of the provided SVG data.
     * @param {string} svgData - new SVG to use.
     * @param {Array<number>} [rotationCenter] - Optional rotation center for the SVG. If not supplied, it will be
     * calculated from the bounding box
     * @fires Skin.event:WasAltered
     */
    setSVG (svgData, rotationCenter) {
        const svgTag = loadSvgString(svgData);
        this._svgImageLoaded = false;

        const {x, y, width, height} = svgTag.viewBox.baseVal;
        // While we're setting the size before the image is loaded, this doesn't cause the skin to appear with the wrong
        // size for a few frames while the new image is loading, because we don't emit the `WasAltered` event, telling
        // drawables using this skin to update, until the image is loaded.
        // We need to do this because the VM reads the skin's `size` directly after calling `setSVG`.
        // TODO: return a Promise so that the VM can read the skin's `size` after the image is loaded.
        //
        // The size comes from the parsed SVG's viewBox, so it is available without
        // materializing the image; that is what makes the deferral below possible.
        this._size[0] = width;
        this._size[1] = height;

        // Discard the handler of any load already in progress, which cancels the
        // effect of that load -- the same thing the reassignment below used to do.
        this._svgImageElement.onload = null;
        this._pendingSVG = {svgTag, x, y, width, height, rotationCenter};
        this._pendingSVGStarted = false;

        // Serializing the SVG (fonts included) and starting the image load is the
        // expensive half of setSVG. Skins are created for every costume of a
        // project but only drawn costumes need a texture, so by default it is left
        // to _materializeSVG() to do that on first use.
        //
        // "On first use" is not reached for a costume edited while the stage is
        // idle, though. getTexture() is only called from a draw, draw() returns
        // early unless the renderer is dirty, and the one thing that marks it dirty
        // is the `WasAltered` event of the image load that has not started yet --
        // a closed loop. The edit then sits invisible until something unrelated
        // asks this skin for a texture, which is exactly what selecting the sprite
        // does (the highlight reads its bounds, which reads the silhouette, which
        // calls getTexture()). A skin that already has a drawable is on screen by
        // definition, so start the load now; costumes nobody is showing keep the
        // deferral.
        if (!DEFER_SVG_MATERIALIZATION || this.attachedDrawables.size > 0) {
            this._materializeSVG();
        }
    }

    /**
     * Turn this skin's pending parsed SVG into a loaded image, and take the metrics
     * that the image load is responsible for. Safe to call more than once: only the
     * first call for a given setSVG() does any work.
     */
    _materializeSVG () {
        if (this._pendingSVGStarted || !this._pendingSVG) {
            return;
        }
        this._pendingSVGStarted = true;

        const {svgTag, x, y, width, height, rotationCenter} = this._pendingSVG;
        const svgText = serializeSvgToString(svgTag, this._renderer.customFonts);
        // Nothing below needs the DOM tree any more, and holding one per costume
        // would be the main cost of deferring: release it now.
        this._pendingSVG.svgTag = null;

        // If there is another load already in progress, replace the old onload to effectively cancel the old load
        this._svgImageElement.onload = () => {
            if (width === 0 || height === 0) {
                // An emptied costume. The MIPs from its previous, non-empty
                // version are still here and getTexture() prefers them over
                // the empty texture, so without this the old artwork would
                // stay on the stage no matter what.
                //
                // `_svgImageLoaded` stays false on purpose. It only gates MIP
                // creation, and createMIP() cannot build one for a zero-sized
                // image: it returns the skin's shared empty texture instead,
                // which caching in _scaledMIPs would then hand to resetMIPs()
                // to delete -- leaving every later fallback of this skin
                // pointing at a dead GL texture. With it false, getTexture()
                // returns that empty texture directly and caches nothing.
                this.resetMIPs();
                super.setEmptyImageData();
                return;
            }

            const maxDimension = Math.ceil(Math.max(width, height));
            const rendererMax = this._renderer.maxTextureDimension;
            let testScale = 2;
            for (testScale; maxDimension * testScale <= rendererMax; testScale *= 2) {
                this._maxTextureScale = testScale;
            }

            this.resetMIPs();

            // `rotationCenter` may have been supplied by the caller (the VM normally
            // does, straight from the project's stored value); otherwise fall back to
            // the centre of the viewBox, which only needs the size, not the image.
            const center = typeof rotationCenter === 'undefined' ?
                this.calculateRotationCenter() : rotationCenter;
            // Compensate for viewbox offset.
            // See https://github.com/LLK/scratch-render/pull/90.
            this._rotationCenter[0] = center[0] - x;
            this._rotationCenter[1] = center[1] - y;

            this._svgImageLoaded = true;

            this.emitWasAltered();
        };

        this._svgImageElement.src = `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`;
    }

}

module.exports = SVGSkin;
