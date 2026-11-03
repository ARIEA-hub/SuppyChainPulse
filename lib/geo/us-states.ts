/**
 * Every US state, the District of Columbia and the five inhabited territories, once.
 *
 * Two questions about a state used to share one list, which is how a hole opened. "Does this title
 * name a state?" needs only names. "Can a reviewer scope a rule to it?" needs a boundary. With one
 * list holding only the four states that had boundaries, a title naming Montana answered the first
 * question with "no" — because the second answer was "no" — and a rule binding Montana could
 * auto-promote at `US-FEDERAL`.
 *
 * So the table here is complete and carries no geometry. `scope.ts` reads the names; `boundaries.ts`
 * generates one boundary target per row from the FIPS code. A test asserts every row has a target,
 * so every state the system can *name* it can also *scope*.
 *
 * FIPS codes are Census Bureau INCITS 38 state codes, the `STATEFP` attribute of TIGER/Line.
 */

export interface UsState {
  /** The name a Federal Register title uses. */
  name: string;
  /** USPS two-letter code; also the suffix of the jurisdiction code (`US-MT`). */
  usps: string;
  /** Two-digit INCITS 38 code, matching TIGER/Line `STATEFP`. */
  fips: string;
  kind: "state" | "district" | "territory";
  /** Other spellings that appear in titles. Longer forms are matched before shorter ones. */
  aliases?: readonly string[];
}

export const US_STATES: readonly UsState[] = [
  { name: "Alabama", usps: "AL", fips: "01", kind: "state" },
  { name: "Alaska", usps: "AK", fips: "02", kind: "state" },
  { name: "Arizona", usps: "AZ", fips: "04", kind: "state" },
  { name: "Arkansas", usps: "AR", fips: "05", kind: "state" },
  { name: "California", usps: "CA", fips: "06", kind: "state" },
  { name: "Colorado", usps: "CO", fips: "08", kind: "state" },
  { name: "Connecticut", usps: "CT", fips: "09", kind: "state" },
  { name: "Delaware", usps: "DE", fips: "10", kind: "state" },
  {
    name: "District of Columbia",
    usps: "DC",
    fips: "11",
    kind: "district",
    aliases: ["Washington, DC", "Washington, D.C.", "Washington DC"],
  },
  { name: "Florida", usps: "FL", fips: "12", kind: "state" },
  { name: "Georgia", usps: "GA", fips: "13", kind: "state" },
  { name: "Hawaii", usps: "HI", fips: "15", kind: "state" },
  { name: "Idaho", usps: "ID", fips: "16", kind: "state" },
  { name: "Illinois", usps: "IL", fips: "17", kind: "state" },
  { name: "Indiana", usps: "IN", fips: "18", kind: "state" },
  { name: "Iowa", usps: "IA", fips: "19", kind: "state" },
  { name: "Kansas", usps: "KS", fips: "20", kind: "state" },
  { name: "Kentucky", usps: "KY", fips: "21", kind: "state" },
  { name: "Louisiana", usps: "LA", fips: "22", kind: "state" },
  { name: "Maine", usps: "ME", fips: "23", kind: "state" },
  { name: "Maryland", usps: "MD", fips: "24", kind: "state" },
  { name: "Massachusetts", usps: "MA", fips: "25", kind: "state" },
  { name: "Michigan", usps: "MI", fips: "26", kind: "state" },
  { name: "Minnesota", usps: "MN", fips: "27", kind: "state" },
  { name: "Mississippi", usps: "MS", fips: "28", kind: "state" },
  { name: "Missouri", usps: "MO", fips: "29", kind: "state" },
  { name: "Montana", usps: "MT", fips: "30", kind: "state" },
  { name: "Nebraska", usps: "NE", fips: "31", kind: "state" },
  { name: "Nevada", usps: "NV", fips: "32", kind: "state" },
  { name: "New Hampshire", usps: "NH", fips: "33", kind: "state" },
  { name: "New Jersey", usps: "NJ", fips: "34", kind: "state" },
  { name: "New Mexico", usps: "NM", fips: "35", kind: "state" },
  { name: "New York", usps: "NY", fips: "36", kind: "state" },
  { name: "North Carolina", usps: "NC", fips: "37", kind: "state" },
  { name: "North Dakota", usps: "ND", fips: "38", kind: "state" },
  { name: "Ohio", usps: "OH", fips: "39", kind: "state" },
  { name: "Oklahoma", usps: "OK", fips: "40", kind: "state" },
  { name: "Oregon", usps: "OR", fips: "41", kind: "state" },
  { name: "Pennsylvania", usps: "PA", fips: "42", kind: "state" },
  { name: "Rhode Island", usps: "RI", fips: "44", kind: "state" },
  { name: "South Carolina", usps: "SC", fips: "45", kind: "state" },
  { name: "South Dakota", usps: "SD", fips: "46", kind: "state" },
  { name: "Tennessee", usps: "TN", fips: "47", kind: "state" },
  { name: "Texas", usps: "TX", fips: "48", kind: "state" },
  { name: "Utah", usps: "UT", fips: "49", kind: "state" },
  { name: "Vermont", usps: "VT", fips: "50", kind: "state" },
  { name: "Virginia", usps: "VA", fips: "51", kind: "state" },
  { name: "Washington", usps: "WA", fips: "53", kind: "state" },
  { name: "West Virginia", usps: "WV", fips: "54", kind: "state" },
  { name: "Wisconsin", usps: "WI", fips: "55", kind: "state" },
  { name: "Wyoming", usps: "WY", fips: "56", kind: "state" },

  { name: "American Samoa", usps: "AS", fips: "60", kind: "territory" },
  { name: "Guam", usps: "GU", fips: "66", kind: "territory" },
  {
    name: "Northern Mariana Islands",
    usps: "MP",
    fips: "69",
    kind: "territory",
    aliases: ["Commonwealth of the Northern Mariana Islands", "CNMI"],
  },
  { name: "Puerto Rico", usps: "PR", fips: "72", kind: "territory" },
  {
    name: "United States Virgin Islands",
    usps: "VI",
    fips: "78",
    kind: "territory",
    aliases: ["U.S. Virgin Islands", "US Virgin Islands", "Virgin Islands"],
  },
];

export const jurisdictionCodeFor = (state: UsState): string => `US-${state.usps}`;
