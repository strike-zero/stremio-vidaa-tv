(self.webpackChunkstremio_theater = self.webpackChunkstremio_theater || []).push([
  [9114],
  {
    6620: (A) => {
      "use strict";
      A.exports = function(A2, k, e, b) {
        var r = self || window;
        try {
          try {
            var a;
            try {
              a = new r.Blob([A2]);
            } catch (k2) {
              (a = new (r.BlobBuilder || r.WebKitBlobBuilder || r.MozBlobBuilder || r.MSBlobBuilder)()).append(A2), a = a.getBlob();
            }
            var f = r.URL || r.webkitURL, i = f.createObjectURL(a), B = new r[k](i, e);
            return f.revokeObjectURL(i), B;
          } catch (b2) {
            return new r[k]("data:application/javascript,".concat(encodeURIComponent(A2)), e);
          }
        } catch (A3) {
          if (!b) throw Error("Inline worker is not supported");
          return new r[b](A3);
        }
      };
    },
    9861: (A, k, e) => {
      var VIDAA_WASM_FEATURE_TESTS = {
        // (module (func (param externref) ref.null extern drop))
        "reference-types": [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 1, 111, 0, 3, 2, 1, 0, 10, 7, 1, 5, 0, 208, 111, 26, 11],
        // (module (func (result i32 i32) i32.const 0 i32.const 0))
        "multivalue": [0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 0, 2, 127, 127, 3, 2, 1, 0, 10, 8, 1, 6, 0, 65, 0, 65, 0, 11],
        // (module (memory 1) (func i32.const 0 i32.const 0 i32.const 0 memory.copy))
        "bulk-memory": [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 10, 14, 1, 12, 0, 65, 0, 65, 0, 65, 0, 252, 10, 0, 0, 11],
        // (module (func f32.const 0 i32.trunc_sat_f32_s drop))
        "nontrapping-fptoint": [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 12, 1, 10, 0, 67, 0, 0, 0, 0, 252, 0, 26, 11]
      };
      function vidaaWasmFeatures() {
        var out = { modern: false, supported: {}, error: null };
        try {
          if (typeof WebAssembly !== "object" || !WebAssembly || typeof WebAssembly.validate !== "function") {
            out.error = "WebAssembly.validate unavailable";
            return out;
          }
          var all = true;
          for (var name in VIDAA_WASM_FEATURE_TESTS) {
            if (!Object.prototype.hasOwnProperty.call(VIDAA_WASM_FEATURE_TESTS, name)) continue;
            var ok = false;
            try {
              ok = WebAssembly.validate(new Uint8Array(VIDAA_WASM_FEATURE_TESTS[name])) === true;
            } catch (e2) {
              ok = false;
              if (!out.error) out.error = name + ": " + (e2 && e2.message || String(e2));
            }
            out.supported[name] = ok;
            if (!ok) all = false;
          }
          out.modern = all;
        } catch (e2) {
          out.modern = false;
          out.error = e2 && e2.message || String(e2);
        }
        return out;
      }
      var ENGINES = {
        modern: { url: "v5-worker.js", version: "0.69.4" },
        legacy: { url: "core-legacy/v5-worker.js", version: "0.57.0" }
      };
      var LEGACY_SCHEMA = 22;
      var LS_KEY = "vidaa_core_engine";
      function storedSchema() {
        try {
          var n = parseInt(window.localStorage.getItem("schema_version"), 10);
          return isNaN(n) ? null : n;
        } catch (err) {
          return null;
        }
      }
      function readOverride() {
        try {
          var m = /[?&]core=(legacy|modern|auto)(?:[&#]|$)/.exec(window.location.search || "");
          if (m) return { value: m[1], source: "query" };
        } catch (err) {
        }
        try {
          var v = window.localStorage ? window.localStorage.getItem(LS_KEY) : null;
          if (v === "legacy" || v === "modern") return { value: v, source: "localStorage" };
        } catch (err) {
        }
        return null;
      }
      function pickEngine() {
        var f;
        try {
          f = vidaaWasmFeatures();
        } catch (err) {
          f = { modern: false, supported: {}, error: err && err.message || String(err) };
        }
        var ov = readOverride();
        var mode, reason;
        if (ov && ov.value !== "auto") {
          mode = ov.value;
          reason = "override via " + ov.source;
        } else if (f.modern) {
          mode = "modern";
          reason = "auto: browser supports every wasm feature the modern engine needs";
        } else if (f.error) {
          mode = "legacy";
          reason = "auto: detection failed (" + f.error + "), using the engine that runs everywhere";
        } else {
          var missing = [];
          for (var name in f.supported) {
            if (Object.prototype.hasOwnProperty.call(f.supported, name) && !f.supported[name]) missing.push(name);
          }
          mode = "legacy";
          reason = "auto: browser lacks wasm " + missing.join(", ");
        }
        var schema = storedSchema();
        var warning = null;
        if (mode === "legacy" && LEGACY_SCHEMA !== null && schema !== null && schema > LEGACY_SCHEMA) {
          if (ov && ov.value === "legacy" && f.modern) {
            mode = "modern";
            reason = "legacy override ignored: this profile was written by a newer core (storage schema " + schema + ") and the legacy engine refuses to downgrade it (max " + LEGACY_SCHEMA + ") - clear the app data to use legacy";
          } else {
            warning = "storage schema " + schema + " is newer than the legacy engine supports (" + LEGACY_SCHEMA + "): the core will refuse to start until the app data is cleared";
          }
        }
        return {
          mode,
          version: ENGINES[mode].version,
          url: ENGINES[mode].url,
          reason,
          override: ov ? ov.value + " (" + ov.source + ")" : null,
          wasmFeatures: f.supported,
          detectError: f.error,
          storageSchema: schema,
          warning
        };
      }
      try {
        window.__vidaaDetectWasmFeatures = vidaaWasmFeatures;
        window.__vidaaPickCoreEngine = pickEngine;
      } catch (err) {
      }
      A.exports = function() {
        var sel = pickEngine();
        try {
          window.__VIDAA_CORE_ENGINE__ = sel;
        } catch (err) {
        }
        try {
          console.log("[core] engine: " + sel.mode + " " + sel.version + " (" + sel.reason + ")");
          if (sel.warning) console.error("[core] " + sel.warning);
        } catch (err) {
        }
        try {
          var w = new Worker(sel.url);
          w.onerror = function(ev) {
            console.error("[core] Worker error (" + sel.mode + " " + sel.version + "):", ev.message || ev);
          };
          return w;
        } catch (err) {
          console.error("[core] Failed to create Worker:", err);
          throw err;
        }
      };
    }
  }
]);
