// ═══════════════════════════════════════════════════════════
// Embedded subtitles: sanitize native <track> cue text
// ═══════════════════════════════════════════════════════════
// Embedded subtitle tracks in MKV/MP4/HLS containers are rendered natively
// by the browser's <video> textTracks engine (VTTCue). On VIDAA TVs and
// Chromium's Matroska demuxer, raw SRT/ASS/SSA cue payloads often leak into
// cue.text unsanitized and render literally on screen:
//   - ASS/SSA override blocks: {\an8}, {\i1}, {\pos(x,y)}, ...
//   - ASS/SSA line-break / space escapes: \N, \n, \h
//   - HTML/SRT/WebVTT formatting tags: <i>, </i>, <font ...>, <br/>, ...
//   - HTML/XML entities: &apos;, &quot;, &amp;, &lt;, &gt;, &#39;, &#x27;
//   - CR/control characters on line breaks (\r\n, \r, \u2028, \uFEFF, ...)
//     which the TV font has no glyph for and draws as rectangular boxes.
//
// This patch hooks every <video> element's textTracks (addtrack, change,
// cuechange, loadedmetadata/loadeddata/canplay, TextTrack.prototype.addCue,
// plus a player-route safety poll) and sanitizes cue.text in place,
// idempotently per cue. Also exposes __vidaaSanitizeSubtitleText(text, opts)
// so text-decode.js can reuse the entity & line-break cleanup for external
// WebVTT tracks without stripping WebVTT's own <i>/<b>/<u> styling tags.
(function() {
    'use strict';

    var RT = window.__vidaaRuntime;
    var log = RT.logger('subs-sanitize');

    var OVERRIDE_TAG = /\{\\[^}\r\n]*\}/g;
    var BR_TAG = /<br\s*\/?>/gi;
    var VTT_TIME_TAG = /<\d{2}:\d{2}(?::\d{2})?\.\d{3}>/g;
    var HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9.:_-]*(?:\s+[^>\r\n]*)?\/?>/g;
    var ENTITY_RE = /&([a-zA-Z][a-zA-Z0-9]*|#\d+|#[xX][0-9a-fA-F]+);/g;

    var ENTITIES = {
        apos: "'",
        quot: '"',
        amp: '&',
        lt: '<',
        gt: '>',
        nbsp: ' ',
        ndash: '\u2013',
        mdash: '\u2014',
        hellip: '\u2026',
        lsquo: '\u2018',
        rsquo: '\u2019',
        ldquo: '\u201C',
        rdquo: '\u201D',
        lrm: '',
        rlm: ''
    };

    // WebVTT's convertCueToDOMTree already handles these as text/entities;
    // decoding &lt;/&gt;/&amp; before WebVTT parsing would turn &lt;i&gt;
    // into a live <i> tag.
    var VTT_NATIVE_ENTITIES = {
        amp: true,
        lt: true,
        gt: true,
        nbsp: true,
        lrm: true,
        rlm: true
    };

    function codePointToString(code) {
        if (code <= 0xFFFF) return String.fromCharCode(code);
        code -= 0x10000;
        return String.fromCharCode(0xD800 + (code >> 10), 0xDC00 + (code & 0x3FF));
    }

    function decodeEntities(str, preserveVtt) {
        return str.replace(ENTITY_RE, function(match, body) {
            if (body.charAt(0) === '#') {
                var isHex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
                var code = parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
                if (isNaN(code) || code <= 0 || code > 0x10FFFF) return match;
                if (preserveVtt && (code === 38 || code === 60 || code === 62 || code === 160)) return match;
                if (code === 10 || code === 13) return code === 13 ? '\r' : '\n';
                if (code === 9 || code === 160) return ' ';
                if (code < 32 || (code >= 0x7F && code <= 0x9F)) return '';
                return codePointToString(code);
            }
            var lower = body.toLowerCase();
            if (preserveVtt && VTT_NATIVE_ENTITIES[lower]) return match;
            if (ENTITIES.hasOwnProperty(body)) return ENTITIES[body];
            if (ENTITIES.hasOwnProperty(lower)) return ENTITIES[lower];
            return match;
        });
    }

    function normalizeLineBreaksAndControls(str) {
        return str
            .replace(/\r\n|\n\r|\r/g, '\n')
            .replace(/[\u000B\u000C\u0085\u2028\u2029]/g, '\n')
            .replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F\uFEFF]/g, '');
    }

    function sanitizeSubtitleText(text, opts) {
        if (typeof text !== 'string' || text.length === 0) return text;
        var preserveVtt = !!(opts && opts.preserveWebVTT);

        var s = normalizeLineBreaksAndControls(text);
        if (!preserveVtt) {
            s = s.replace(/\t/g, ' ');
        }

        if (s.indexOf('{\\') !== -1) {
            s = s.replace(OVERRIDE_TAG, '');
        }

        if (!preserveVtt && s.indexOf('\\') !== -1) {
            s = s.replace(/\\N/g, '\n').replace(/\\n/g, '\n').replace(/\\h/g, ' ');
        }

        if (!preserveVtt && s.indexOf('<') !== -1) {
            s = s.replace(BR_TAG, '\n')
                 .replace(VTT_TIME_TAG, '')
                 .replace(HTML_TAG, '');
        }

        if (s.indexOf('&') !== -1) {
            s = decodeEntities(s, preserveVtt);
            s = normalizeLineBreaksAndControls(s);
        }

        if (!preserveVtt) {
            s = s.replace(/[ \t]+\n/g, '\n')
                 .replace(/\n[ \t]+/g, '\n')
                 .replace(/\n{3,}/g, '\n\n')
                 .replace(/^[ \t\n]+|[ \t\n]+$/g, '');
        }

        return s;
    }

    function isSubtitleTrack(track) {
        if (!track) return false;
        var kind = track.kind;
        return !kind || kind === 'subtitles' || kind === 'captions';
    }

    function sanitizeCue(cue) {
        if (!cue || typeof cue.text !== 'string') return false;
        var raw = cue.text;
        if (cue.__vidaaSanitizedText === raw) return false;
        var clean = sanitizeSubtitleText(raw);
        if (clean !== raw) {
            try { cue.text = clean; } catch (e) {}
        }
        try { cue.__vidaaSanitizedText = cue.text; } catch (e) {}
        return clean !== raw;
    }

    function sanitizeCueList(list) {
        if (!list || !list.length) return 0;
        var changed = 0;
        for (var i = 0; i < list.length; i++) {
            if (sanitizeCue(list[i])) changed++;
        }
        return changed;
    }

    function sanitizeTrack(track) {
        if (!isSubtitleTrack(track)) return 0;
        var changed = 0;
        try { changed += sanitizeCueList(track.cues); } catch (e) {}
        try { changed += sanitizeCueList(track.activeCues); } catch (e) {}
        return changed;
    }

    function hookTrack(track) {
        if (!track || track.__vidaaSubSanitizeHooked || !isSubtitleTrack(track)) return;
        track.__vidaaSubSanitizeHooked = true;
        try {
            track.addEventListener('cuechange', function() {
                sanitizeTrack(track);
            });
        } catch (e) {}
    }

    function sanitizeVideo(video) {
        if (!video || !video.textTracks) return 0;
        var total = 0;
        for (var i = 0; i < video.textTracks.length; i++) {
            var track = video.textTracks[i];
            hookTrack(track);
            total += sanitizeTrack(track);
        }
        return total;
    }

    function hookVideo(video) {
        if (!video || !video.textTracks || video.__vidaaSubSanitizeHooked) return;
        video.__vidaaSubSanitizeHooked = true;
        try {
            video.textTracks.addEventListener('addtrack', function(ev) {
                if (ev && ev.track) {
                    hookTrack(ev.track);
                    sanitizeTrack(ev.track);
                }
            });
            video.textTracks.addEventListener('change', function() {
                sanitizeVideo(video);
            });
            video.addEventListener('loadedmetadata', function() { sanitizeVideo(video); });
            video.addEventListener('loadeddata', function() { sanitizeVideo(video); });
            video.addEventListener('canplay', function() { sanitizeVideo(video); });
        } catch (e) {}
        sanitizeVideo(video);
    }

    try {
        if (typeof window.TextTrack === 'function' && window.TextTrack.prototype && typeof window.TextTrack.prototype.addCue === 'function') {
            var origAddCue = window.TextTrack.prototype.addCue;
            window.TextTrack.prototype.addCue = function(cue) {
                if (isSubtitleTrack(this)) sanitizeCue(cue);
                return origAddCue.apply(this, arguments);
            };
        }
    } catch (e) {}

    if (RT.dom && RT.dom.onVideoAdded) {
        RT.dom.onVideoAdded(hookVideo);
    }
    if (RT.dom && RT.dom.onVideoChanged) {
        RT.dom.onVideoChanged(function(v) { if (v) hookVideo(v); });
    }
    var initialVideo = (RT.dom && RT.dom.currentVideo) ? RT.dom.currentVideo() : document.querySelector('video');
    if (initialVideo) hookVideo(initialVideo);

    RT.poll(function() {
        var video = (RT.dom && RT.dom.currentVideo) ? RT.dom.currentVideo() : document.querySelector('video');
        if (!video) return;
        if (!video.__vidaaSubSanitizeHooked) hookVideo(video);
        else sanitizeVideo(video);
    }, 1000, { route: 'player', quiet: true });

    window.__vidaaSanitizeSubtitleText = sanitizeSubtitleText;
    window.__vidaaSanitizeVideoSubtitles = sanitizeVideo;

    log('Embedded subtitle sanitizer loaded');
})();
