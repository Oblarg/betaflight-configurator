<template>
    <div class="flex flex-col gap-2 text-sm">
        <div v-for="g in groups" :key="g.group" class="flex flex-col gap-1">
            <span class="text-xs font-semibold">{{ g.label }}</span>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2">
                <div v-for="s in g.sliders" :key="s.key" class="flex flex-col gap-1" :title="s.hint">
                    <div class="flex justify-between text-xs">
                        <span class="text-dimmed">{{ s.label }}</span>
                        <span class="font-mono text-dimmed">{{ s.symbol }} {{ format(weights[s.key]) }}</span>
                    </div>
                    <div class="flex items-center gap-2 text-xs">
                        <span class="w-10 text-right">{{ s.left }}</span>
                        <USlider
                            :model-value="sliderOf(weights[s.key], s.range)"
                            :min="0"
                            :max="SLIDER_MAX"
                            :step="1"
                            :disabled="disabled"
                            class="grow"
                            @update:model-value="(pos) => set(s.key, weightAt(sliderValue(pos), s.range))"
                            @dblclick="set(s.key, DEFAULT_WEIGHTS[s.key])"
                        />
                        <span class="w-10">{{ s.right }}</span>
                    </div>
                </div>
            </div>
        </div>
        <div class="flex items-center gap-2">
            <UButton
                size="xs"
                variant="link"
                color="neutral"
                :icon="advanced ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
                :label="$t('whippyflightWeightsAdvanced')"
                @click="advanced = !advanced"
            />
            <UButton
                v-if="!sameWeights(weights, defaults)"
                size="xs"
                variant="link"
                icon="i-lucide-rotate-ccw"
                :label="$t('whippyflightWeightsReset')"
                :disabled="disabled"
                @click="weights = { ...defaults }"
            />
            <span v-if="changed" class="text-xs text-warning">{{ $t("whippyflightWeightsChanged") }}</span>
        </div>
        <div v-if="advanced" class="flex flex-col gap-2 pl-2">
            <div v-for="g in groups" :key="g.group" class="flex flex-wrap items-center gap-4">
                <span class="w-20 text-xs font-semibold">{{ g.label }}</span>
                <label v-for="f in g.fields" :key="f.key" class="flex items-center gap-2 text-xs">
                    <span class="text-dimmed">{{ f.label }}</span>
                    <UInputNumber
                        :model-value="weights[f.key]"
                        :min="f.step"
                        :step="f.step"
                        :format-options="{ useGrouping: false, maximumSignificantDigits: 4 }"
                        :disabled="disabled"
                        size="xs"
                        class="w-28"
                        @update:model-value="(v) => v && v > 0 && set(f.key, v)"
                    />
                </label>
            </div>
            <p class="text-xs text-dimmed">{{ $t("whippyflightWeightsAdvancedHint") }}</p>
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                <label v-for="f in tauFields" :key="f.key" class="flex items-center gap-2">
                    <span class="text-dimmed">{{ f.label }}</span>
                    <UInputNumber
                        :model-value="weights[f.key] * f.scale"
                        :min="f.step"
                        :step="f.step"
                        :format-options="{ useGrouping: false, maximumSignificantDigits: 4 }"
                        :disabled="disabled"
                        size="xs"
                        class="w-28"
                        @update:model-value="(v) => v && v > 0 && set(f.key, v / f.scale)"
                    />
                </label>
                <span v-if="horizonUnderPacket" class="text-warning">
                    {{ $t("whippyflightFfHorizonUnderPacket", { packet: format(1e3 / rxHz!) }) }}
                </span>
                <UButton
                    v-if="!sameTimeConstants(weights, defaultTaus)"
                    size="xs"
                    variant="link"
                    icon="i-lucide-rotate-ccw"
                    :label="$t('whippyflightWeightsReset')"
                    :disabled="disabled"
                    @click="weights = { ...weights, ...defaultTaus }"
                />
                <span v-if="derivative" class="text-dimmed">
                    {{ $t("whippyflightTauDeriv") }} {{ format(1e3 * derivative.tau) }}
                </span>
            </div>
            <div
                v-if="derivative"
                class="grid grid-cols-[auto_auto_1fr] gap-x-3 text-xs text-dimmed tabular-nums w-fit"
            >
                <template v-for="(stage, i) in derivative.stages" :key="i">
                    <span>{{ stageLabel(stage) }}</span>
                    <span class="text-right font-mono">{{ format(1e3 * stage.delay) }} ms</span>
                    <span :class="stage.recorded ? '' : 'text-warning'">{{ stageNote(stage) }}</span>
                </template>
                <span class="border-t border-default">{{ $t("whippyflightDerivativeSum") }}</span>
                <span class="border-t border-default text-right font-mono">{{ format(1e3 * derivative.tau) }} ms</span>
                <span />
            </div>
            <p class="text-xs text-dimmed">{{ $t("whippyflightTauHint") }}</p>
            <USwitch
                :model-value="weights.gyroNoise"
                :label="$t('whippyflightGyroNoise')"
                :disabled="disabled"
                size="xs"
                @update:model-value="(on) => (weights = { ...weights, gyroNoise: on })"
            />
            <p class="text-xs text-dimmed">{{ $t("whippyflightGyroNoiseHint") }}</p>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useTranslation } from "i18next-vue";
import {
    DEFAULT_WEIGHTS,
    GROUP_KEYS,
    INTEGRAL_RANGE,
    sameTimeConstants,
    sameWeights,
    SLIDER_MAX,
    sliderOf,
    STIFFNESS_RANGE,
    weightAt,
    WEIGHT_GROUPS,
    type TimeConstants,
    type WeightGroup,
    type WeightKey,
    type WeightRange,
    type Weights,
} from "@/js/whippyflight/weights";
import type { DerivativeStage, DerivativeTrace } from "@/js/whippyflight/pipeline";

type FrontRanges = Partial<Record<"sigmaRate" | "sigmaInt", WeightRange | null>>;

const props = defineProps<{
    /** The weights the current gains were computed with, if known. */
    recorded: Weights | null;
    /** What sets the derivative's time constant on the shown fit's airframe, if there is one. */
    derivative: DerivativeTrace | null;
    /** The spans the shown fit's fronts searched, where it has them; the sliders cover those instead. */
    frontRanges?: FrontRanges | null;
    yawFrontRanges?: FrontRanges | null;
    /** The rate the shown fit's receiver packets arrived at, if known. */
    rxHz?: number | null;
    disabled?: boolean;
}>();
const weights = defineModel<Weights>({ required: true });

const { t } = useTranslation();
const advanced = ref(false);

const changed = computed(() => props.recorded !== null && !sameWeights(weights.value, props.recorded));
const defaultTaus: TimeConstants = { tauInt: DEFAULT_WEIGHTS.tauInt, ffHorizon: DEFAULT_WEIGHTS.ffHorizon };
const defaults: Weights = { ...DEFAULT_WEIGHTS };

const tauFields = computed<{ key: keyof TimeConstants; label: string; scale: number; step: number }[]>(() => [
    { key: "tauInt", label: t("whippyflightTauInt"), scale: 1, step: 0.01 },
    { key: "ffHorizon", label: t("whippyflightFfHorizon"), scale: 1e3, step: 0.5 },
]);

const horizonUnderPacket = computed(() => !!props.rxHz && weights.value.ffHorizon < 1 / props.rxHz);

interface Slider {
    key: WeightKey;
    label: string;
    hint: string;
    symbol: string;
    left: string;
    right: string;
    range: WeightRange;
}

const groups = computed<
    {
        group: WeightGroup;
        label: string;
        sliders: Slider[];
        fields: { key: WeightKey; label: string; step: number }[];
    }[]
>(() =>
    WEIGHT_GROUPS.map((group) => {
        const keys = GROUP_KEYS[group];
        const ranges = group === "yaw" ? props.yawFrontRanges : props.frontRanges;
        return {
            group,
            label: t(group === "yaw" ? "whippyflightWeightsYaw" : "whippyflightWeightsPitchRoll"),
            sliders: [
                {
                    key: keys.rate,
                    label: t("whippyflightWeightResponse"),
                    hint: t("whippyflightWeightResponseHint"),
                    symbol: "σ_rate",
                    left: t("whippyflightWeightStiff"),
                    right: t("whippyflightWeightSmooth"),
                    range: ranges?.sigmaRate ?? STIFFNESS_RANGE,
                },
                {
                    key: keys.int,
                    label: t("whippyflightWeightIntegral"),
                    hint: t("whippyflightWeightIntegralHint"),
                    symbol: "σ_int",
                    left: t("whippyflightWeightFirm"),
                    right: t("whippyflightWeightLoose"),
                    range: ranges?.sigmaInt ?? INTEGRAL_RANGE,
                },
            ],
            fields: [
                { key: keys.rate, label: t("whippyflightSigmaRate"), step: 0.01 },
                { key: keys.int, label: t("whippyflightSigmaInt"), step: 0.0001 },
            ],
        };
    }),
);

function set(key: WeightKey, value: number) {
    weights.value = { ...weights.value, [key]: value };
}

/** USlider emits an array for range sliders and may emit undefined. */
function sliderValue(pos: number | number[] | undefined): number {
    return Array.isArray(pos) ? pos[0] : (pos ?? 0);
}

function stageLabel(stage: DerivativeStage): string {
    const filter = { kind: stage.kind, hz: format(stage.cutoff) };
    const label = t(stage.source === "gyro" ? "whippyflightDerivativeGyro" : "whippyflightDerivativeDterm", filter);
    return stage.max_cutoff === null
        ? label
        : `${label} ${t("whippyflightDerivativeDynamic", { max: format(stage.max_cutoff) })}`;
}

function stageNote(stage: DerivativeStage): string {
    return stage.recorded ? "" : t("whippyflightDerivativeDefault");
}

function format(value: number): string {
    return String(Number(value.toPrecision(3)));
}
</script>
