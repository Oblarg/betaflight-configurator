import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import type { Diagnostics } from "../../src/js/whippyflight/diagnostics";
import type { Airframe, FlightIndex, Job, Workspace } from "../../src/js/whippyflight/pipeline";
import { DEFAULT_WEIGHTS, type RecordedWeights, type WeightGroup } from "../../src/js/whippyflight/weights";
import type { FrontPoint, FrontReport } from "../../src/js/whippyflight/front";

/** An in-memory working directory; jobs behave like the scripts they stand for. */
const { disk } = vi.hoisted(() => ({
    disk: {
        logs: [] as { name: string; size: number; flights: { duration_s: number; kept_s?: number }[] }[],
        index: null as FlightIndex | null,
        fits: new Map<string, { flights: string[]; modified: number }>(),
        /** What each fit's logs record in their headers. */
        airframes: {} as Record<string, Airframe>,
        /** Fits whose sensor noise has been extracted. */
        noise: new Set<string>(),
        gainsFit: null as string | null,
        gainsWeights: null as RecordedWeights | null,
        flicks: null as string | null,
        /** Each fit's scored Pareto fronts, by `<fit>/<group>`. */
        fronts: new Map<string, FrontReport>(),
        clock: 1,
        jobs: [] as Job[],
        fail: new Set<string>(),
    },
}));

vi.mock("../../src/js/msp", () => ({ default: { promise: vi.fn(), send_message: vi.fn() } }));
vi.mock("../../src/js/utils/checkCompatibility", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    isTauriDesktop: () => true,
}));
vi.mock("../../src/composables/useDataflashPull", () => ({
    useDataflashPull: () => ({ progress: { value: 0 }, pull: vi.fn() }),
}));
vi.mock("../../src/composables/useDataflashErase", () => ({
    useDataflashErase: () => ({ start: vi.fn(), cancel: vi.fn() }),
}));
vi.mock("../../src/composables/useMspCliSession", () => ({ send: vi.fn(), isMspCliSupported: () => false }));
vi.mock("../../src/js/whippyflight/pipeline", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/js/whippyflight/pipeline")>();
    const { FRONT_VERSION } = await import("../../src/js/whippyflight/front");
    const { GROUP_KEYS } = await import("../../src/js/whippyflight/weights");
    const diagnostics = (flights: string[]): Diagnostics =>
        ({
            heldout_method: "x",
            kept_s: 1,
            axes: {},
            warnings: [],
            flights: flights.map((label, i) => ({ label: `logs/${label}`, kept_s: 10 + i })),
        }) as unknown as Diagnostics;
    return {
        ...actual,
        checkEnv: vi.fn(),
        setupPython: vi.fn(async (_python: string, onOutput: (line: { line: string; stderr: boolean }) => void) => {
            onOutput({ line: "Python 3.12.4: /usr/local/bin/python3", stderr: false });
            return "/data/whippyflight-python/bin/python3";
        }),
        readWorkspace: vi.fn(async (): Promise<Workspace> => ({
            logs: disk.logs.map(({ name, size }) => ({ name, size })),
            hasFlightIndex: !!disk.index,
            hasCliDump: false,
            fits: [...disk.fits].map(([id, fit]) => ({
                id,
                hasCoefficients: true,
                hasDiagnostics: true,
                hasNoise: disk.noise.has(id),
                noiseRms: disk.noise.has(id) ? { gyro: 0.5, motor: 40, motor_speed_exponent: null } : null,
                turbulence: null,
                latency: null,
                hasFront: disk.fronts.has(`${id}/pitchRoll`),
                hasYawFront: disk.fronts.has(`${id}/yaw`),
                plots: [],
                modified: fit.modified,
            })),
            hasGains: !!disk.gainsFit,
            gainsFit: disk.gainsFit,
            gainsWeights: disk.gainsWeights,
            hasFlicks: !!disk.flicks,
            flickPlots: [],
        })),
        readFlightIndex: vi.fn(async () => structuredClone(disk.index)),
        readFile: vi.fn(async () => (await import("./whippyflight_fixtures")).makeBlob()),
        readDiagnostics: vi.fn(async (_dir: string, id: string) => diagnostics(disk.fits.get(id)!.flights)),
        readAirframe: vi.fn(async (_dir: string, id: string) => disk.airframes[id] ?? {}),
        runJob: vi.fn(async (_toolchain: unknown, _dir: string, job: Job) => {
            disk.jobs.push(job);
            if (job.kind === "scan") {
                disk.index ??= {};
                for (const name of job.logs) {
                    const log = disk.logs.find((l) => l.name === name)!;
                    disk.index[name] = {
                        size: log.size,
                        flights: log.flights.map((f, i) => ({
                            index: i + 1,
                            ...f,
                            reason: f.kept_s === undefined ? "short" : null,
                        })),
                    };
                }
            } else if (job.kind === "fit") {
                if (disk.fail.has(job.fit)) {
                    return 1;
                }
                disk.fits.set(job.fit, { flights: job.flights, modified: disk.clock++ });
            } else if (job.kind === "noise") {
                disk.noise.add(job.fit);
            } else if (job.kind === "gen") {
                disk.gainsFit = job.fit;
                disk.gainsWeights = job.weights;
                disk.flicks = null;
            }
            return 0;
        }),
        flyFlicks: vi.fn(async (_dir: string, _rates: unknown) => {
            disk.flicks = disk.gainsFit;
            return { fit: disk.gainsFit, flicks: [] };
        }),
        readFlicks: vi.fn(async () => ({ fit: disk.flicks, flicks: [] })),
        scoreFront: vi.fn(async (_dir: string, fit: string, group: WeightGroup): Promise<FrontReport> => {
            const job = [...disk.jobs]
                .reverse()
                .find((j: Job) => j.kind === "front" && j.fit === fit && j.group === group) as Job & {
                kind: "front";
            };
            const keys = GROUP_KEYS[group === "yaw" ? "pitchRoll" : "yaw"];
            const point = (sigma_rate: number, sigma_int: number, grid: [number, number]): FrontPoint => ({
                sigma_rate,
                sigma_int,
                grid,
                kick_iae_ms: 100 * sigma_rate,
                rough_v: 0.002 / sigma_rate,
                delay_margin_ms: 3,
                trim_deg: 100 * sigma_int,
            });
            const report: FrontReport = {
                version: FRONT_VERSION,
                fit,
                group,
                held: {
                    sigma_rate: job.weights[keys.rate],
                    sigma_int: job.weights[keys.int],
                },
                dt: job.dt ?? 1 / 4000,
                tau_deriv: 0.006,
                tau_int: job.weights.tauInt,
                resolution: job.grid.resolution,
                idle_rps: job.grid.idleRps,
                structured: true,
                gyro_noise: job.weights.gyroNoise,
                gyro_filters: true,
                max_margin_ms: 16,
                bf_rough_v: null,
                points: [point(0.6, 0.06, [0, 0]), point(0.4, 0.02, [1, 1])],
            };
            disk.fronts.set(`${fit}/${group}`, report);
            return structuredClone(report);
        }),
        readFront: vi.fn(async (_dir: string, fit: string, group: WeightGroup) =>
            structuredClone(disk.fronts.get(`${fit}/${group}`)!),
        ),
        deleteFit: vi.fn(async (_dir: string, id: string) => void disk.fits.delete(id)),
        reveal: vi.fn(async () => undefined),
        pickFiles: vi.fn(async (): Promise<string[]> => []),
        importFiles: vi.fn(async (_dir: string, paths: string[], dump: boolean) => {
            if (dump) {
                return ["cli_dump.txt"];
            }
            const names = paths.map((p) => p.split("/").at(-1)!);
            disk.logs.push(...names.map((name) => ({ name, size: 30, flights: [{ duration_s: 40, kept_s: 35 }] })));
            return names;
        }),
    };
});

import { useWhippyFlightPipeline } from "../../src/composables/useWhippyFlightPipeline";
import { useWhippyFlightStore } from "../../src/stores/whippyflight";
import { useConnectionStore } from "../../src/stores/connection";
import * as pipelineIo from "../../src/js/whippyflight/pipeline";

function setup() {
    const store = useWhippyFlightStore();
    store.settings.workdir = "/w";
    store.env = { pythonVersion: "3.12", missingModules: [], hasMatplotlib: false };
    return { store, pipeline: useWhippyFlightPipeline() };
}

describe("WhippyFlight stored settings", () => {
    beforeEach(() => setActivePinia(createPinia()));

    it("reads a σ_int saved as a rate error as the integral state it is", async () => {
        const weights = { ...DEFAULT_WEIGHTS, sigmaInt: 0.012, tauInt: 3 };
        localStorage.setItem("whippyflight", JSON.stringify({ whippyflight: { rateUnit: "rot", weights } }));
        const store = useWhippyFlightStore();
        expect(store.settings.weights.sigmaInt).toBeCloseTo(0.036, 12);
        // Once saved in rotations it stays.
        store.settings.workdir = "/w";
        await nextTick();
        setActivePinia(createPinia());
        expect(useWhippyFlightStore().settings.weights.sigmaInt).toBeCloseTo(0.036, 12);
        localStorage.removeItem("whippyflight");
    });

    it("gives weights saved without yaw's pitch and roll's, weighing gyro noise at the default horizon, and drops a saved τ_deriv", () => {
        const weights = { sigmaRate: 0.3, sigmaInt: 0.002, tauInt: 5 };
        localStorage.setItem(
            "whippyflight",
            JSON.stringify({
                whippyflight: { rateUnit: "rot", integralUnit: "rot", weights: { ...weights, tauDeriv: 0.01 } },
            }),
        );
        expect(useWhippyFlightStore().settings.weights).toEqual({
            ...weights,
            yawSigmaRate: 0.3,
            yawSigmaInt: 0.002,
            ffHorizon: 0.005,
            gyroNoise: true,
        });
        localStorage.removeItem("whippyflight");
    });
});

describe("WhippyFlight pipeline flight selection", () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        Object.assign(disk, {
            logs: [],
            index: null,
            fits: new Map(),
            airframes: {},
            noise: new Set(),
            gainsFit: null,
            gainsWeights: null,
            flicks: null,
            fronts: new Map(),
            clock: 1,
            jobs: [],
        });
        vi.mocked(pipelineIo.flyFlicks).mockClear();
        disk.fail.clear();
        disk.logs.push({ name: "a.bbl", size: 10, flights: [{ duration_s: 0.5 }, { duration_s: 60, kept_s: 50 }] });
    });

    it("scans new logs and selects their usable flights", async () => {
        const { store, pipeline } = setup();
        await pipeline.refreshWorkspace();
        expect(pipeline.unscanned.value).toEqual(["a.bbl"]);
        await pipeline.scanLogs();
        expect(store.selectedFlights).toEqual(["a.bbl#2"]);

        // A deselected flight stays deselected; a new log's flights arrive selected.
        store.selectedFlights = [];
        disk.logs.push({ name: "b.bbl", size: 20, flights: [{ duration_s: 30, kept_s: 25 }] });
        await pipeline.refreshWorkspace();
        await pipeline.scanLogs();
        expect(disk.jobs.filter((j) => j.kind === "scan").map((j) => (j as { logs: string[] }).logs)).toEqual([
            ["a.bbl"],
            ["b.bbl"],
        ]);
        expect(store.selectedFlights).toEqual(["b.bbl#1"]);
        expect(pipeline.currentStep.value).toBe("fit");
    });

    it("sets up Python in an environment of its own and uses it", async () => {
        const { store, pipeline } = setup();
        store.env = { pythonVersion: "3.12", missingModules: ["whippyflight"], hasMatplotlib: false };
        await pipeline.refreshWorkspace();
        // Only the plots need Python.
        expect(pipeline.currentStep.value).not.toBe("setup");
        expect(pipeline.plotsReady.value).toBe(false);
        const jobs = disk.jobs.length;

        // A failed install keeps pip's output to read.
        vi.mocked(pipelineIo.setupPython).mockImplementationOnce(async (_python, onOutput) => {
            onOutput({ line: "ERROR: No matching distribution", stderr: true });
            throw "installing the packages failed (exit code 1)";
        });
        await pipeline.setupPython();
        expect(store.error).toBe("installing the packages failed (exit code 1)");
        expect(store.output.map((l) => l.line)).toEqual(["ERROR: No matching distribution"]);
        expect(store.settings.python).toBe("python3");
        expect(disk.jobs.length).toBe(jobs);

        vi.mocked(pipelineIo.checkEnv).mockResolvedValueOnce({
            pythonVersion: "3.12",
            missingModules: [],
            hasMatplotlib: true,
        });
        await pipeline.setupPython();
        expect(pipelineIo.setupPython).toHaveBeenLastCalledWith("python3", expect.any(Function));
        expect(store.error).toBe("");
        expect(store.settings.python).toBe("/data/whippyflight-python/bin/python3");
        expect(pipelineIo.checkEnv).toHaveBeenLastCalledWith({ python: "/data/whippyflight-python/bin/python3" });
        expect(pipeline.plotsReady.value).toBe(true);
    });

    it("keeps one fit per selection and computes gains from the one shown", async () => {
        const { store, pipeline } = setup();
        disk.logs.push({ name: "b.bbl", size: 20, flights: [{ duration_s: 30, kept_s: 25 }] });
        await pipeline.refreshWorkspace();
        await pipeline.scanLogs();
        disk.airframes.b_1 = {
            loop_hz: 4000,
            stick_rates: {
                rates_type: 3,
                rc_rates: [23, 23, 25],
                rates: [100, 100, 65],
                rc_expo: [62, 62, 68],
                rate_limits: [1998, 1998, 1998],
            },
            idle_rps: 120,
        };

        await pipeline.runFit();
        expect(store.activeFit).toBe("a_2+b_1");
        await pipeline.runFitEach(store.selectedFlights);
        expect(store.workspace?.fits.map((f) => f.id).sort()).toEqual(["a_2", "a_2+b_1", "b_1"]);
        expect(store.activeFit).toBe("a_2");
        expect(store.diagnostics?.flights.map((f) => f.label)).toEqual(["logs/a.bbl#2"]);

        // No FC, and a_2's log doesn't record its loop rate: nothing to compute gains for.
        await pipeline.runGains();
        expect(disk.gainsFit).toBeNull();
        expect(pipeline.gainsLoop.value).toBeNull();

        // No FC, but b_1's log does: gains for the log's loop rate, flicks at the log's max rates.
        await pipeline.selectFit("b_1");
        expect(pipeline.gainsLoop.value).toEqual({ dt: 1 / 4000, from: "log" });
        await pipeline.runGains();
        // The fit's sensor noise is extracted first, for the gains to weigh. The grid starts at
        // the idle speed the log recorded.
        expect(disk.jobs.slice(-2)).toEqual([
            { kind: "noise", fit: "b_1", flight: "b.bbl#1" },
            { kind: "gen", dt: null, fit: "b_1", weights: DEFAULT_WEIGHTS, grid: { resolution: 3, idleRps: 120 } },
        ]);
        expect(disk.gainsFit).toBe("b_1");
        expect(store.gains).not.toBeNull();
        expect(vi.mocked(pipelineIo.flyFlicks).mock.calls.at(-1)?.[1]).toEqual({
            rps: [1000 / 360, 1000 / 360, 650 / 360],
            from: "log",
        });
        // The new gains are flown through flicks on the same fit; no matplotlib, so no plot job.
        expect(store.flicks?.fit).toBe("b_1");
        expect(disk.jobs.some((j) => j.kind === "flickPlots")).toBe(false);
        expect(pipeline.currentStep.value).toBe("upload");

        // Plots are only written on request, and their directory opened.
        await pipeline.savePlots("fit");
        expect(disk.jobs.at(-1)).toEqual({ kind: "fitPlots", fit: "b_1" });
        expect(pipelineIo.reveal).toHaveBeenLastCalledWith("/w", "fits/b_1/plots");
        let before = disk.jobs.length;
        await pipeline.savePlots("gains");
        expect(disk.jobs.slice(before)).toEqual([
            { kind: "flickPlots" },
            { kind: "gainPlots" },
            { kind: "occupancyPlots" },
        ]);
        expect(pipelineIo.reveal).toHaveBeenLastCalledWith("/w", "gains/plots");
        // Without flicks or a recorded fit, only the gains themselves.
        disk.flicks = null;
        disk.gainsFit = null;
        await pipeline.refreshWorkspace();
        before = disk.jobs.length;
        await pipeline.savePlots("gains");
        expect(disk.jobs.slice(before)).toEqual([{ kind: "gainPlots" }]);
        disk.gainsFit = "b_1";
        await pipeline.refreshWorkspace();
        expect(store.error).toBe("");

        // A connected FC's loop rate and max rates win over the log's.
        useConnectionStore().connectionValid = true;
        store.status = { pidDt: 0.000125 } as typeof store.status;
        vi.spyOn(store, "refreshStatus").mockResolvedValue(store.status);
        // The weights and grid in the settings are what the gains are computed with, from the
        // idle speed entered in the controller settings.
        store.settings.weights = { ...DEFAULT_WEIGHTS, sigmaRate: 0.2 };
        store.settings.resolution = 4;
        store.idleRps = 130;
        await pipeline.runGains();
        // ...once.
        expect(disk.jobs.at(-1)).toEqual({
            kind: "gen",
            dt: 0.000125,
            fit: "b_1",
            weights: { ...DEFAULT_WEIGHTS, sigmaRate: 0.2 },
            grid: { resolution: 4, idleRps: 130 },
        });
        expect(store.workspace?.gainsWeights).toEqual({ ...DEFAULT_WEIGHTS, sigmaRate: 0.2 });
        store.settings.weights = { ...DEFAULT_WEIGHTS };
        store.settings.resolution = 3;
        expect(vi.mocked(pipelineIo.flyFlicks).mock.calls.at(-1)?.[1]).toMatchObject({ from: "fc" });

        await pipeline.selectFit("a_2");
        expect(pipeline.currentStep.value).toBe("gains");

        await pipeline.removeFit("a_2");
        expect(store.activeFit).toBe("b_1");
    });

    it("explores a fit's Pareto front and makes a point of it the gains", async () => {
        const { store, pipeline } = setup();
        disk.logs.push({ name: "b.bbl", size: 20, flights: [{ duration_s: 30, kept_s: 25 }] });
        disk.airframes.b_1 = { loop_hz: 4000 };
        await pipeline.refreshWorkspace();
        await pipeline.scanLogs();
        store.selectedFlights = ["b.bbl#1"];
        await pipeline.runFit();
        expect(store.activeFit).toBe("b_1");
        expect(store.front).toBeNull();

        store.settings.weights = { ...DEFAULT_WEIGHTS, tauInt: 3 };
        const explore = () => pipeline.exploreFront("pitchRoll");
        await explore();
        expect(store.error).toBe("");
        // The fit's noise first; then the front at the weights' τ_int.
        expect(disk.jobs.slice(-2)).toEqual([
            { kind: "noise", fit: "b_1", flight: "b.bbl#1" },
            {
                kind: "front",
                dt: null,
                fit: "b_1",
                group: "pitchRoll",
                weights: { ...DEFAULT_WEIGHTS, tauInt: 3 },
                grid: { resolution: 3, idleRps: 0 },
            },
        ]);
        expect(store.front?.fit).toBe("b_1");
        expect(store.workspace?.fits.find((f) => f.id === "b_1")?.hasFront).toBe(true);
        // Exploring computes no gains, and leaves the weights.
        expect(disk.gainsFit).toBeNull();
        expect(store.settings.weights).toEqual({ ...DEFAULT_WEIGHTS, tauInt: 3 });

        // Picking a point solves its gains over the grid, at the front's loop period and grid.
        await pipeline.pickFrontPoint("pitchRoll", 1);
        const picked = { ...DEFAULT_WEIGHTS, sigmaRate: 0.4, sigmaInt: 0.02, tauInt: 3 };
        expect(disk.jobs.at(-1)).toEqual({
            kind: "gen",
            dt: 1 / 4000,
            fit: "b_1",
            weights: picked,
            grid: { resolution: 3, idleRps: 0 },
        });
        expect(store.settings.weights).toEqual(picked);
        expect(store.workspace?.gainsWeights).toEqual(picked);
        expect(store.gains).not.toBeNull();
        expect(store.flicks?.fit).toBe("b_1");
        expect(pipeline.currentStep.value).toBe("upload");

        // The yaw front holds pitch and roll at the weights.
        await pipeline.exploreFront("yaw");
        expect(disk.jobs.at(-1)).toMatchObject({ kind: "front", group: "yaw", weights: picked });
        expect(store.yawFront?.held?.sigma_rate).toBe(0.4);
        expect(store.front?.group).toBe("pitchRoll");
        expect(store.workspace?.fits.find((f) => f.id === "b_1")?.hasYawFront).toBe(true);
        expect(store.settings.weights).toEqual(picked);
        // A yaw point changes only yaw's weights.
        await pipeline.pickFrontPoint("yaw", 1);
        const yawPicked = { ...picked, yawSigmaRate: 0.4, yawSigmaInt: 0.02 };
        expect(disk.jobs.at(-1)).toMatchObject({ kind: "gen", weights: yawPicked });
        expect(store.settings.weights).toEqual(yawPicked);

        // A fit's fronts are read back with the fit.
        store.front = null;
        store.yawFront = null;
        await pipeline.refreshWorkspace();
        expect((store.front as FrontReport | null)?.fit).toBe("b_1");
        expect((store.yawFront as FrontReport | null)?.group).toBe("yaw");
        store.settings.weights = { ...DEFAULT_WEIGHTS };
    });

    it("scans and selects imported logs", async () => {
        const { store, pipeline } = setup();
        await pipeline.refreshWorkspace();
        await pipeline.scanLogs();
        vi.mocked(pipelineIo.pickFiles).mockResolvedValueOnce(["/elsewhere/other.bbl"]);
        await pipeline.importLogs(false);
        expect(pipelineIo.importFiles).toHaveBeenCalledWith("/w", ["/elsewhere/other.bbl"], false);
        expect(store.selectedFlights).toEqual(["a.bbl#2", "other.bbl#1"]);

        // Cancelling the picker imports nothing.
        vi.mocked(pipelineIo.importFiles).mockClear();
        await pipeline.importLogs(true);
        expect(pipelineIo.importFiles).not.toHaveBeenCalled();
        expect(store.busy).toBeNull();
    });

    it("stops fitting each flight at the first failure", async () => {
        const { store, pipeline } = setup();
        disk.logs.push({ name: "b.bbl", size: 20, flights: [{ duration_s: 30, kept_s: 25 }] });
        await pipeline.refreshWorkspace();
        await pipeline.scanLogs();
        disk.fail.add("a_2");
        await pipeline.runFitEach(store.selectedFlights);
        expect(disk.jobs.filter((j) => j.kind === "fit")).toHaveLength(1);
        expect(disk.fits.size).toBe(0);
        expect(store.busy).toBeNull();
    });
});
