import type { Sourced } from "../src/change.ts";

type SourcedString<T extends Sourced<string>> = T;

type ProvenanceCases = [
  SourcedString<{ value: ""; provenance: "exact"; how: "x" }>,
  SourcedString<{ value: "value"; provenance: "inferred"; how: "x" }>,
  SourcedString<{ value: null; provenance: "unavailable"; how: "x" }>,
  // @ts-expect-error An exact source must have a value.
  SourcedString<{ value: null; provenance: "exact"; how: "x" }>,
  // @ts-expect-error An inferred source must have a value.
  SourcedString<{ value: null; provenance: "inferred"; how: "x" }>,
  // @ts-expect-error An unavailable source has no value.
  SourcedString<{ value: "value"; provenance: "unavailable"; how: "x" }>,
];
