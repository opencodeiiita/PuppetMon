import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { EffectScheduler, type EffectPack } from "@pocket-party/effects";
import { WebEffectRuntime } from "./webEffectRuntime";
import type { SameBoyModule } from "../../../packages/sameboy-wasm";
import { NO_COMPATIBLE_PACK_MESSAGE } from "./effectPacks";
import {
  captureSaveStateFromCore,
  getPinnedCoreVersion,
  loadSaveStateRecord,
  readBatteryBytesFromCore,
  restoreSaveStateIntoCore,
  storeBatterySave,
  storeSaveStateRecord,
} from "./saveStorage";

// SameBoy GB_model_t constants from Core/model.h.
export const MODEL_DMG_B = 0x002;
export const MODEL_CGB_E = 0x205;

// GB_key_t order in SameBoy/Core/joypad.h.
const keys = new Map([
  ["ArrowRight", 0],
  ["ArrowLeft", 1],
  ["ArrowUp", 2],
  ["ArrowDown", 3],
  ["KeyZ", 4],
  ["KeyX", 5],
  ["Backspace", 6],
  ["Enter", 7],
]);

function modelName(model: number): string {
  return model === MODEL_CGB_E ? "CGB (Game Boy Color)" : "DMG (Game Boy)";
}

function compatibilityLabel(cgbFlag: number): string {
  if (cgbFlag === 0xc0) return "CGB only";
  if (cgbFlag === 0x80) return "Dual DMG/CGB";
  return "DMG";
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes % 1024 === 0 ? 0 : 1)} KiB`;
  return `${bytes} B`;
}

export function GameScreen({
  core,
  handle,
  romSha256,
  effectPack = null,
  initialBatteryStatus = "",
  initialStorageError = "",
  initialHasSaveState = false,
}: {
  core: SameBoyModule;
  handle: number;
  romSha256: string;
  effectPack?: EffectPack | null;
  initialBatteryStatus?: string;
  initialStorageError?: string;
  initialHasSaveState?: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const heldRef = useRef<Set<number>>(new Set());
  const batterySaveInFlight = useRef<Promise<void> | null>(null);
  const modelSelectId = useId();

  const width = core._sb_width(handle);
  const height = core._sb_height(handle);
  const detectedModel = core._sb_detected_model(handle);
  const cgbFlag = core._sb_cgb_flag(handle);
  const cgbOnly = cgbFlag === 0xc0;
  const hasBattery = core._sb_save_battery_size(handle) > 0;
  const coreVersion = getPinnedCoreVersion(core);

  const [paused, setPaused] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);
  const [activeModel, setActiveModel] = useState(() => core._sb_model(handle));
  const [controlError, setControlError] = useState("");
  const [batteryStatus, setBatteryStatus] = useState(() =>
    hasBattery
      ? initialBatteryStatus || "Battery RAM ready"
      : "No battery-backed RAM",
  );
  const [saveStateStatus, setSaveStateStatus] = useState(() =>
    initialHasSaveState
      ? `Save state available (SameBoy v${coreVersion})`
      : "No save state stored",
  );
  const [storageError, setStorageError] = useState(initialStorageError);
  const [saveBusy, setSaveBusy] = useState(false);
  const [effectStatuses, setEffectStatuses] =
    useState<Record<string, string>>({});

  const runtime = useMemo(
    () => new WebEffectRuntime(core, handle, romSha256, heldRef.current),
    [core, handle, romSha256],
  );

  const scheduler = useMemo(
    () => effectPack
      ? new EffectScheduler(
          effectPack,
          runtime,
          core._sb_frame_rate(handle) || 59.7275,
        )
      : null,
    [effectPack, runtime, core, handle, activeModel],
  );

  const refreshEffects = useCallback(() => {
    const next = Object.fromEntries(
      (effectPack?.effects ?? []).map((effect) => [
        effect.id,
        runtime.supports(effect)
          ? scheduler?.status(effect.id) ?? "Unavailable"
          : "Unsupported",
      ]),
    );

    setEffectStatuses((previous) =>
      JSON.stringify(previous) === JSON.stringify(next)
        ? previous
        : next,
    );
  }, [effectPack, scheduler, runtime]);

  const resetEffects = useCallback(() => {
    scheduler?.clear();
    runtime.reset();
    refreshEffects();
  }, [scheduler, runtime, refreshEffects]);

  useEffect(() => {
    refreshEffects();
    return () => {
      scheduler?.clear();
      runtime.reset();
    };
  }, [scheduler, runtime, refreshEffects]);

  function activateEffect(id: string) {
    if (!paused) scheduler?.queue(id);
    refreshEffects();
  }

  useEffect(() => {
    setPaused(false);
    setControlError("");
    setActiveModel(core._sb_model(handle));
    setResetVersion(0);
    setBatteryStatus(
      hasBattery
        ? initialBatteryStatus || "Battery RAM ready"
        : "No battery-backed RAM",
    );
    setSaveStateStatus(
      initialHasSaveState
        ? `Save state available (SameBoy v${coreVersion})`
        : "No save state stored",
    );
    setStorageError(initialStorageError);
  }, [
    core,
    handle,
    romSha256,
    hasBattery,
    coreVersion,
    initialBatteryStatus,
    initialHasSaveState,
    initialStorageError,
  ]);

  const flushBatterySave = useCallback(
    async (force = false) => {
      if (!hasBattery || !handle) return;
      if (batterySaveInFlight.current) {
        await batterySaveInFlight.current;
        return;
      }
      if (!force && !core._sb_get_battery_dirty(handle)) return;

      const task = (async () => {
        try {
          const bytes = readBatteryBytesFromCore(core, handle);
          if (!bytes) return;
          await storeBatterySave(romSha256, bytes);
          setStorageError("");
          setBatteryStatus(
            `Saved battery data (${formatByteSize(bytes.byteLength)})`,
          );
        } catch (reason) {
          setStorageError(
            reason instanceof Error
              ? reason.message
              : "Could not save cartridge battery data.",
          );
        }
      })();

      batterySaveInFlight.current = task;
      try {
        await task;
      } finally {
        if (batterySaveInFlight.current === task) {
          batterySaveInFlight.current = null;
        }
      }
    },
    [core, handle, romSha256, hasBattery],
  );

  useEffect(() => {
    if (!hasBattery) return;
    const interval = window.setInterval(() => {
      void flushBatterySave(false);
    }, 500);
    const onHide = () => {
      if (document.visibilityState === "hidden") {
        void flushBatterySave(false);
      }
    };
    const onPageHide = () => {
      void flushBatterySave(false);
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [hasBattery, flushBatterySave]);

  const releaseAllKeys = useCallback(() => {
    heldRef.current.clear();
    runtime.syncKeys();
  }, [runtime]);

  const renderSingleFrame = useCallback(() => {
    const screen = canvas.current;
    if (!screen || !width || !height) return;
    const context = screen.getContext("2d", { alpha: false });
    if (!context) return;
    context.imageSmoothingEnabled = false;
    const address = core._sb_frame(handle);
    if (!address) return;
    const frame = context.createImageData(width, height);
    frame.data.set(
      core.HEAPU8.subarray(address, address + frame.data.length),
    );
    context.putImageData(frame, 0, 0);
  }, [core, handle, width, height]);

  function handleTogglePause() {
    if (!paused) {
      void flushBatterySave(false);
    }
    setPaused((p) => !p);
  }

  function handleReset() {
    resetEffects();
    setControlError("");
    releaseAllKeys();
    void flushBatterySave(false);
    if (!core._sb_reset(handle)) {
      setControlError(core.UTF8ToString(core._sb_get_last_error()));
      return;
    }
    setActiveModel(core._sb_model(handle));
    if (paused) {
      renderSingleFrame();
    } else {
      setResetVersion((v) => v + 1);
    }
  }

  function handleModelChange(nextModel: number) {
    resetEffects();
    setControlError("");
    releaseAllKeys();
    void flushBatterySave(false);
    if (!core._sb_set_model(handle, nextModel)) {
      setControlError(core.UTF8ToString(core._sb_get_last_error()));
      return;
    }
    setActiveModel(core._sb_model(handle));
    if (paused) {
      renderSingleFrame();
    } else {
      setResetVersion((v) => v + 1);
    }
  }

  async function handleSaveState() {
    if (saveBusy) return;
    setStorageError("");
    setSaveBusy(true);
    try {
      const record = captureSaveStateFromCore(core, handle, romSha256);
      await storeSaveStateRecord(record);
      setSaveStateStatus(
        `Saved state (${formatByteSize(record.bytes.byteLength)}, SameBoy v${record.coreVersion})`,
      );
      if (hasBattery && core._sb_get_battery_dirty(handle)) {
        await flushBatterySave(false);
      }
    } catch (reason) {
      setStorageError(
        reason instanceof Error ? reason.message : "Could not save emulator state.",
      );
    } finally {
      setSaveBusy(false);
    }
  }

  async function handleLoadState() {
    if (saveBusy) return;
    setStorageError("");
    setSaveBusy(true);
    try {
      const record = await loadSaveStateRecord(romSha256);
      resetEffects();
      restoreSaveStateIntoCore(core, handle, record, romSha256);
      releaseAllKeys();
      setActiveModel(core._sb_model(handle));
      if (paused) {
        renderSingleFrame();
      } else {
        setResetVersion((v) => v + 1);
      }
      setSaveStateStatus(
        `Loaded saved state (SameBoy v${coreVersion})`,
      );
    } catch (reason) {
      setStorageError(
        reason instanceof Error ? reason.message : "Could not load emulator state.",
      );
    } finally {
      setSaveBusy(false);
    }
  }

  useEffect(() => {
    if (paused) return;
    runtime.setRunning(true);
    const screen = canvas.current!;
    const context = screen.getContext("2d", { alpha: false })!;
    context.imageSmoothingEnabled = false;
    const frame = context.createImageData(width, height);
    const usualRate = core._sb_frame_rate(handle);
    const nominalInterval = usualRate > 0 ? 1000 / usualRate : 1000 / 59.7275;
    let targetInterval = nominalInterval;
    let lastNow = 0;
    let accumulator = 0;
    let request = 0;

    function draw(now: number) {
      if (!lastNow) {
        lastNow = now;
        accumulator = targetInterval;
      } else {
        // Cap catch-up delta so background tabs do not fast-forward uncontrollably.
        accumulator = Math.min(
          accumulator + Math.max(0, now - lastNow),
          nominalInterval * 4,
        );
        lastNow = now;
      }

      let lastAddress = 0;
      while (accumulator >= targetInterval) {
        scheduler?.tick();
        const address = core._sb_frame(handle);
        if (!address) return;
        runtime.afterFrame();
        if (scheduler) refreshEffects();
        lastAddress = address;
        const durationMs = core._sb_frame_duration_ms(handle);
        targetInterval = durationMs > 0 ? durationMs : nominalInterval;
        accumulator -= targetInterval;
      }

      if (lastAddress) {
        // A core allocation may have replaced the Wasm heap view.
        frame.data.set(
          core.HEAPU8.subarray(lastAddress, lastAddress + frame.data.length),
        );
        context.putImageData(frame, 0, 0);
      }
      request = requestAnimationFrame(draw);
    }

    const held = heldRef.current;
    function press(event: KeyboardEvent) {
      const key = keys.get(event.code);
      if (key === undefined || event.ctrlKey || event.metaKey || event.altKey)
        return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("button,input,textarea,select,[contenteditable]")
      )
        return;
      event.preventDefault();
      if (event.repeat || held.has(key)) return;
      held.add(key);
      runtime.syncKeys();
    }
    function release(event: KeyboardEvent) {
      const key = keys.get(event.code);
      if (key !== undefined && held.delete(key))
        runtime.syncKeys();
    }
    function clear() {
      releaseAllKeys();
    }

    screen.focus({ preventScroll: true });
    window.addEventListener("keydown", press);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", clear);
    request = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(request);
      runtime.setRunning(false);
      window.removeEventListener("keydown", press);
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", clear);
      releaseAllKeys();
    };
  }, [core, handle, width, height, paused, resetVersion, releaseAllKeys, scheduler, runtime, refreshEffects]);

  return (
    <>
      <div className="model-bar">
        <div className="model-badge" data-testid="detected-model">
          <span className="badge-label">Detected Model:</span>{" "}
          <strong>{modelName(detectedModel)}</strong>
          <span className="badge-pill">{compatibilityLabel(cgbFlag)}</span>
        </div>
        <div className="model-override">
          <label htmlFor={modelSelectId}>Model override</label>
          <select
            id={modelSelectId}
            value={activeModel}
            onChange={(event) => handleModelChange(Number(event.target.value))}
          >
            <option value={MODEL_DMG_B} disabled={cgbOnly}>
              DMG (Game Boy)
            </option>
            <option value={MODEL_CGB_E}>CGB (Game Boy Color)</option>
          </select>
        </div>
      </div>

      <div className="display">
        <canvas
          ref={canvas}
          width={width}
          height={height}
          tabIndex={0}
          aria-label="Game Boy screen"
          aria-describedby="controls"
        />
      </div>

      <div className="screen-info">
        <span>
          {width} × {height} px · {paused ? "Paused" : "Running"}
        </span>
        <div className="action-buttons">
          <button
            type="button"
            aria-pressed={paused}
            onClick={handleTogglePause}
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <button type="button" className="secondary" onClick={handleReset}>
            Reset
          </button>
        </div>
      </div>

      <section className="save-panel" aria-label="Battery and save state">
        <div className="save-row">
          <div className="save-meta">
            <span className="save-label">Battery Save:</span>{" "}
            <span className="save-value" data-testid="battery-status">
              {batteryStatus}
            </span>
          </div>
          {hasBattery && (
            <button
              type="button"
              className="secondary"
              disabled={saveBusy}
              onClick={() => void flushBatterySave(true)}
            >
              Save Battery
            </button>
          )}
        </div>

        <div className="save-row">
          <div className="save-meta">
            <span className="save-label">Save State:</span>{" "}
            <span className="save-value" data-testid="save-state-status">
              {saveStateStatus}
            </span>
          </div>
          <div className="action-buttons">
            <button
              type="button"
              disabled={saveBusy}
              onClick={() => void handleSaveState()}
            >
              Save State
            </button>
            <button
              type="button"
              className="secondary"
              disabled={saveBusy}
              onClick={() => void handleLoadState()}
            >
              Load State
            </button>
          </div>
        </div>
      </section>

      <section
        className="effect-panel"
        aria-label="Effect pack"
        data-testid="effect-pack-panel"
      >
        <div className="save-row">
          <div className="save-meta">
            <span className="save-label">Effect Pack:</span>{" "}
            <span
              className={effectPack ? "save-value" : "effect-unmatched"}
              data-testid="effect-pack-status"
            >
              {effectPack
                ? `${effectPack.name} (v${effectPack.packVersion})`
                : NO_COMPATIBLE_PACK_MESSAGE}
            </span>
          </div>
          {effectPack && (
            <span className="badge-pill">
              {effectPack.effects.length}{" "}
              {effectPack.effects.length === 1 ? "effect" : "effects"}
            </span>
          )}
        </div>

        <div className="rom-hash-row">
          <span className="save-label">Local ROM SHA-256:</span>{" "}
          <code className="rom-hash" data-testid="rom-sha256">
            {romSha256}
          </code>
        </div>

        {effectPack && (
          <ul className="effect-list" data-testid="effect-list">
            {effectPack.effects.map((effect) => (
              <li key={effect.id} className="effect-item">
                <span className="effect-title">{effect.label}</span>
                <span
                  className="badge-pill"
                  data-testid={`effect-status-${effect.id}`}
                >
                  {effectStatuses[effect.id] ?? "Unavailable"}
                  {effectStatuses[effect.id] === "Active" && paused
                    ? " (paused)"
                    : ""}
                </span>
                {effect.operation.type === "spawnRandomPiece" &&
                  effectStatuses[effect.id] === "Active" &&
                  runtime.selectedPiece && (
                    <strong>
                      Spawned piece: {runtime.selectedPiece}
                    </strong>
                  )}
                <button
                  type="button"
                  disabled={
                    paused || effectStatuses[effect.id] !== "Ready"
                  }
                  onClick={() => activateEffect(effect.id)}
                >
                  Activate {effect.label}
                </button>
                <span className="effect-meta">
                  {effect.operation.type} · cooldown {effect.cooldown}s
                  {effect.duration > 0 ? ` · ${effect.duration}s duration` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {controlError && <p role="alert">{controlError}</p>}
      {storageError && (
        <p role="alert" data-testid="save-error">
          {storageError}
        </p>
      )}

      <div id="controls">
        <span>
          <kbd>Arrows</kbd> Move
        </span>
        <span>
          <kbd>Z</kbd> A
        </span>
        <span>
          <kbd>X</kbd> B
        </span>
        <span>
          <kbd>Enter</kbd> Start
        </span>
        <span>
          <kbd>Backspace</kbd> Select
        </span>
      </div>
    </>
  );
}
