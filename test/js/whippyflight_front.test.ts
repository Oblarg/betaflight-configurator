import { describe, expect, it } from "vitest";
import {
    dominates,
    frontIndexOf,
    frontRanges,
    frontWeights,
    paretoOptimal,
    type FrontPoint,
    type FrontReport,
} from "../../src/js/whippyflight/front";
import { DEFAULT_WEIGHTS } from "../../src/js/whippyflight/weights";

const point = (over: Partial<FrontPoint>): FrontPoint => ({
    sigma_rate: 0.5,
    sigma_int: 0.06,
    grid: [0, 0],
    kick_iae_ms: 50,
    rough_v: 0.003,
    delay_margin_ms: 3,
    trim_deg: 6,
    ...over,
});

describe("WhippyFlight Pareto front", () => {
    it("dominates only when no worse anywhere and better somewhere", () => {
        const base = point({});
        expect(dominates(point({ kick_iae_ms: 40 }), base)).toBe(true);
        // More delay margin is better; the rest lower.
        expect(dominates(point({ delay_margin_ms: 4 }), base)).toBe(true);
        expect(dominates(point({ delay_margin_ms: 2 }), base)).toBe(false);
        expect(dominates(point({ kick_iae_ms: 40, rough_v: 0.004 }), base)).toBe(false);
        expect(dominates(base, point({}))).toBe(false);
    });

    it("compares without roughness when a point lacks it", () => {
        expect(dominates(point({ rough_v: null, trim_deg: 5 }), point({}))).toBe(true);
    });

    it("marks the points nothing dominates", () => {
        const points = [
            point({ kick_iae_ms: 40, rough_v: 0.005 }),
            point({ kick_iae_ms: 60, rough_v: 0.002 }),
            point({ kick_iae_ms: 70, rough_v: 0.006 }),
        ];
        expect(paretoOptimal(points)).toEqual([true, true, false]);
        // On kick recovery and delay margin alone (equal margins), only the fastest.
        expect(paretoOptimal(points, ["kick_iae_ms", "delay_margin_ms"])).toEqual([true, false, false]);
    });

    it("finds the point with given weights", () => {
        const report = {
            group: "pitchRoll",
            tau_deriv: 0.015,
            tau_int: 5,
            gyro_noise: true,
            points: [point({}), point({ sigma_rate: 0.2 })],
        } as FrontReport;
        const weights = { ...DEFAULT_WEIGHTS, sigmaRate: 0.2, sigmaInt: 0.06, tauInt: 5 };
        expect(frontIndexOf(report, weights)).toBe(1);
        expect(frontIndexOf(report, { ...weights, sigmaRate: 0.3 })).toBe(-1);
        // Its gains were computed with its τ_int, not another.
        expect(frontIndexOf(report, { ...weights, tauInt: 10 })).toBe(-1);
        // A front that predates the horizon setting had the default.
        expect(frontIndexOf(report, { ...weights, ffHorizon: 0.0025 })).toBe(-1);
        expect(frontIndexOf({ ...report, ff_horizon: 0.0025 }, { ...weights, ffHorizon: 0.0025 })).toBe(1);
        expect(frontIndexOf(report, { ...weights, gyroNoise: false })).toBe(-1);
        expect(frontIndexOf(report, null)).toBe(-1);
        // The yaw front's points are yaw's weights.
        const yaw = { ...report, group: "yaw" } as FrontReport;
        expect(frontIndexOf(yaw, { ...weights, yawSigmaRate: 0.9 })).toBe(-1);
        expect(frontIndexOf(yaw, { ...weights, yawSigmaRate: 0.2, yawSigmaInt: 0.06 })).toBe(1);
    });

    it("puts a point's weights in its group", () => {
        const yaw = { group: "yaw", tau_deriv: 0.01, tau_int: 3, ff_horizon: 0.008, gyro_noise: false } as FrontReport;
        expect(frontWeights(yaw, point({ sigma_rate: 0.15, sigma_int: 0.001 }), DEFAULT_WEIGHTS)).toEqual({
            ...DEFAULT_WEIGHTS,
            yawSigmaRate: 0.15,
            yawSigmaInt: 0.001,
            tauInt: 3,
            ffHorizon: 0.008,
            gyroNoise: false,
        });
    });

    it("spans the sliders over the weights it searched", () => {
        const report = {
            points: [
                point({ sigma_rate: 0.05, sigma_int: 0.0003 }),
                point({ sigma_rate: 1.1, sigma_int: 0.003 }),
                point({ sigma_rate: 0.3, sigma_int: 0.001 }),
            ],
        } as FrontReport;
        expect(frontRanges(report)).toEqual({ sigmaRate: [0.05, 1.1], sigmaInt: [0.0003, 0.003] });
        // A weight held at one value has no span to slide over.
        const flat = { points: [point({ sigma_rate: 0.05 }), point({ sigma_rate: 1.1 })] } as FrontReport;
        expect(frontRanges(flat).sigmaInt).toBeNull();
    });
});
