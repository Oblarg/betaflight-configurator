/*
 * This file is part of Betaflight.
 *
 * Betaflight is free software. You can redistribute this software
 * and/or modify this software under the terms of the GNU General
 * Public License as published by the Free Software Foundation,
 * either version 3 of the License, or (at your option) any later
 * version.
 *
 * Betaflight is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 *
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public
 * License along with this software.
 *
 * If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * The LQR cost weights gains are computed with, and the sliders over them. Each weight is the
 * excursion its state may make (Bryson's rule): smaller is a stiffer hold on that state. Pitch and
 * roll share one set of excursions and yaw has its own.
 *
 * σ_rate trades disturbance rejection against motor noise and delay margin: stiffer kicks back
 * faster but is rougher. σ_int trades how firmly the integral holds attitude against a CG shift
 * against delay margin.
 *
 * The controller's derivative state is fed back but not weighted. Its time constant stands in for
 * the airframe's gyro and D-term filters, so it's taken from the fit, not weighted.
 * The integral's leak would be set by how long gusts last, which the logs don't show, so it's left
 * at a default to adjust by hand. So is the feedforward's horizon: shorter follows the sticks more
 * tightly but pushes harder on each step of the setpoint.
 *
 * The cost weighs the turbulence and gyro noise the fit measured; leaving the gyro noise out
 * designs as if the gyro were clean, which the roughness measure still charges for.
 */

export interface Weights {
    /** Pitch and roll's rate excursion, rot/s. */
    sigmaRate: number;
    /** Pitch and roll's integral-state excursion: the attitude error the integral holds, rot. */
    sigmaInt: number;
    /** Yaw's, as pitch and roll's. */
    yawSigmaRate: number;
    yawSigmaInt: number;
    /** The integral's leak time constant, s. */
    tauInt: number;
    /** What the feedforward inverts the attitude response over, s. */
    ffHorizon: number;
    /** Whether the LQR weighs the fit's gyro noise. */
    gyroNoise: boolean;
}

/** The weights' numeric keys. */
export type WeightKey = { [K in keyof Weights]: Weights[K] extends number ? K : never }[keyof Weights];

export type TimeConstants = Pick<Weights, "tauInt" | "ffHorizon">;

/** The axes a set of excursions acts on. */
export type WeightGroup = "pitchRoll" | "yaw";

export const WEIGHT_GROUPS: readonly WeightGroup[] = ["pitchRoll", "yaw"];

/** Each group's excursion keys. */
export const GROUP_KEYS: Record<WeightGroup, { rate: WeightKey; int: WeightKey }> = {
    pitchRoll: { rate: "sigmaRate", int: "sigmaInt" },
    yaw: { rate: "yawSigmaRate", int: "yawSigmaInt" },
};

/** The design crate's defaults. */
export const DEFAULT_WEIGHTS: Readonly<Weights> = {
    sigmaRate: 0.3,
    sigmaInt: 0.06,
    yawSigmaRate: 0.3,
    yawSigmaInt: 0.06,
    tauInt: 5,
    ffHorizon: 0.005,
    gyroNoise: true,
};

/**
 * Weights as recorded with gains, whose yaw excursions are absent or null where they were pitch
 * and roll's, which weighed the gyro noise where it's absent, and which had the default horizon
 * where it's absent.
 */
export type RecordedWeights = Omit<Weights, "yawSigmaRate" | "yawSigmaInt" | "gyroNoise" | "ffHorizon"> &
    Partial<Record<"yawSigmaRate" | "yawSigmaInt", number | null>> & { gyroNoise?: boolean; ffHorizon?: number };

/** `recorded` with yaw's excursions filled in. */
export function fullWeights(recorded: RecordedWeights): Weights {
    return {
        sigmaRate: recorded.sigmaRate,
        sigmaInt: recorded.sigmaInt,
        yawSigmaRate: recorded.yawSigmaRate ?? recorded.sigmaRate,
        yawSigmaInt: recorded.yawSigmaInt ?? recorded.sigmaInt,
        tauInt: recorded.tauInt,
        ffHorizon: recorded.ffHorizon ?? DEFAULT_WEIGHTS.ffHorizon,
        gyroNoise: recorded.gyroNoise ?? true,
    };
}

/** A slider's log-scale span of one weight: its value at 0 and at {@link SLIDER_MAX}. */
export type WeightRange = readonly [number, number];

/** Stiff (left) to smooth (right), rot/s. */
export const STIFFNESS_RANGE: WeightRange = [0.05, 2];
/** Firm (left) to loose (right). */
export const INTEGRAL_RANGE: WeightRange = [0.02, 0.25];
export const SLIDER_MAX = 100;

/** Where `value` sits on a slider over `range`, clamped to its ends. */
export function sliderOf(value: number, [lo, hi]: WeightRange): number {
    const position = (SLIDER_MAX * Math.log(value / lo)) / Math.log(hi / lo);
    return Math.min(SLIDER_MAX, Math.max(0, position));
}

/** The weight at slider `position` over `range`, to 3 significant figures. */
export function weightAt(position: number, [lo, hi]: WeightRange): number {
    return Number((lo * (hi / lo) ** (position / SLIDER_MAX)).toPrecision(3));
}

export function sameTimeConstants(a: TimeConstants, b: TimeConstants): boolean {
    return a.tauInt === b.tauInt && a.ffHorizon === b.ffHorizon;
}

export function sameWeights(a: Weights, b: Weights): boolean {
    return (
        a.sigmaRate === b.sigmaRate &&
        a.sigmaInt === b.sigmaInt &&
        a.yawSigmaRate === b.yawSigmaRate &&
        a.yawSigmaInt === b.yawSigmaInt &&
        a.gyroNoise === b.gyroNoise &&
        sameTimeConstants(a, b)
    );
}
