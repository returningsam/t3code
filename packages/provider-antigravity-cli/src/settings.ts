/**
 * Antigravity CLI instance settings. Shared by the server driver and the
 * client settings form, so it holds only browser-safe schema code.
 *
 * @module provider-antigravity-cli/settings
 */
import { CustomModelSetting } from "@t3tools/contracts/model";
import {
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  type ProviderSettingsFormOption,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const AUTO_MODE_ESCALATIONS = [
  { value: "deny", label: "Deny and continue" },
  { value: "ask", label: "Ask me" },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;

export const AntigravityCliSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("agy").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the agy binary.",
        providerSettingsForm: { placeholder: "agy", clearWhenEmpty: "omit" },
      }),
    ),
    autoModeEscalations: Schema.Literals(AUTO_MODE_ESCALATIONS.map((option) => option.value)).pipe(
      Schema.withDecodingDefault(Effect.succeed("deny" as const)),
      Schema.annotateKey({
        title: "Auto mode escalations",
        description:
          "What Auto does when agy's review flags an action. Deny and continue declines it and lets the agent keep working. Ask me waits for your approval.",
        providerSettingsForm: {
          control: "select",
          options: AUTO_MODE_ESCALATIONS,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "autoModeEscalations"] },
);
export type AntigravityCliSettings = typeof AntigravityCliSettings.Type;

const decodeAntigravityCliSettings = Schema.decodeUnknownOption(AntigravityCliSettings);

/** The Auto escalation an instance's stored `config` resolves to; undefined when it doesn't decode. */
export const resolveAntigravityAutoModeEscalations = (config: unknown) =>
  Option.getOrUndefined(decodeAntigravityCliSettings(config ?? {}))?.autoModeEscalations;
