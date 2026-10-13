/**
 * Golden dataset for the vector match threshold (spec §10 test 3).
 *
 * Each pair is an RFP need and a contractor capability with a human judgement of whether the
 * contractor genuinely fits. The judgements are the durable asset; extend this file as reviewers
 * label real matches.
 *
 * READ BEFORE TRUSTING `assumedScore`: those numbers are placeholders chosen to sit on either side of
 * 0.78, not output from the production embedder. Tests that use them verify the *gate* — that the
 * pipeline keeps >= 0.78 and drops < 0.78 — not that 0.78 is the right cutoff.
 * `npm run embeddings:calibrate -- --run` embeds the `need`/`capability` text with the production
 * composite embedder and is the run that can validate or overturn 0.78.
 *
 * The negatives are deliberately *hard*: mostly same-industry, often same NAICS code, differing by
 * specialisation, scale or setting (residential vs industrial, potable water vs coolant). Easy
 * negatives — landscaping against switchgear — prove nothing about where the cutoff belongs, because
 * any threshold separates them. `difficulty` records which is which so a calibration report can show
 * whether the cutoff survives the hard cases.
 */
export interface GoldenPair {
  id: string;
  need: string;
  capability: string;
  match: boolean;
  /** Placeholder score for the gate tests; NOT model output. */
  assumedScore: number;
  /** `hard`: same industry or NAICS, separated by specialisation. `easy`: unrelated trades. */
  difficulty: "hard" | "easy";
  note?: string;
}

export const GOLDEN_TRADE_PAIRS: readonly GoldenPair[] = [
  // --- positives: the contractor genuinely fits the need ---------------------------------------
  { id: "tp-cooling", need: "Liquid-cooled GPU hall with direct-to-chip CDUs", capability: "Immersion and direct-to-chip cooling installation", match: true, assumedScore: 0.93, difficulty: "hard" },
  { id: "tp-spec-test-3", need: "Liquid Submersion Cooling", capability: "Data Center Chillers", match: true, assumedScore: 0.84, difficulty: "hard", note: "The positive pair named in spec §10 test 3." },
  { id: "tp-switchgear", need: "Sparkies for a substation pad", capability: "Medium-voltage switchgear electricians", match: true, assumedScore: 0.88, difficulty: "hard" },
  { id: "tp-rtu", need: "HVAC replacement on 40 rooftop units", capability: "Commercial rooftop unit replacement", match: true, assumedScore: 0.86, difficulty: "hard" },
  { id: "tp-earthwork", need: "Dirt work and grading for a data hall pad", capability: "Heavy civil excavation and grading", match: true, assumedScore: 0.81, difficulty: "hard" },
  { id: "tp-abatement", need: "Asbestos abatement before demolition", capability: "Licensed asbestos and lead abatement", match: true, assumedScore: 0.79, difficulty: "hard" },
  { id: "tp-boundary", need: "Structural steel erection", capability: "Ironworkers for structural steel and rebar", match: true, assumedScore: 0.78, difficulty: "hard", note: "Exactly on the threshold: must pass." },
  { id: "tp-transformer", need: "Transformer installation and medium-voltage terminations", capability: "High-voltage electrical contractor, substations and transformers", match: true, assumedScore: 0.92, difficulty: "hard" },
  { id: "tp-transmission", need: "Overhead transmission line reconductoring", capability: "Linemen for distribution and transmission line work", match: true, assumedScore: 0.9, difficulty: "hard" },
  { id: "tp-slang-electrical", need: "Need sparkies to pull wire and set conduit on the fit-out", capability: "Commercial electrical contractor, conduit and wiring", match: true, assumedScore: 0.87, difficulty: "hard", note: "Slang need against formal capability: the composite embedding exists for this." },
  { id: "tp-cdu-loop", need: "Coolant distribution units and secondary fluid loops for AI racks", capability: "Data centre liquid cooling: CDUs, manifolds and loop commissioning", match: true, assumedScore: 0.91, difficulty: "hard" },
  { id: "tp-process-pipe", need: "Process pipework and pipefitting for a chilled-water plant", capability: "Industrial pipefitters, welded carbon and stainless pipework", match: true, assumedScore: 0.85, difficulty: "hard" },
  { id: "tp-slab", need: "Poured foundations and slab for a control house", capability: "Concrete foundations, footings and flatwork", match: true, assumedScore: 0.88, difficulty: "hard" },
  { id: "tp-rebar", need: "Rebar placement for equipment pads", capability: "Structural steel and reinforcing bar placement", match: true, assumedScore: 0.83, difficulty: "hard" },
  { id: "tp-masonry", need: "CMU block work for a substation control building", capability: "Commercial masonry, block and brick", match: true, assumedScore: 0.86, difficulty: "hard" },
  { id: "tp-roof", need: "Re-roof a 200,000 sq ft distribution warehouse", capability: "Commercial roofing, TPO and modified bitumen", match: true, assumedScore: 0.89, difficulty: "hard" },
  { id: "tp-drywall", need: "Drywall and acoustic insulation for office fit-out", capability: "Drywall, taping and insulation contractor", match: true, assumedScore: 0.9, difficulty: "hard" },
  { id: "tp-coating", need: "Industrial coatings on structural steel", capability: "Industrial painting and protective coatings", match: true, assumedScore: 0.87, difficulty: "hard" },
  { id: "tp-welding", need: "On-site welding of structural connections", capability: "Certified field welders, structural and pressure", match: true, assumedScore: 0.88, difficulty: "hard" },
  { id: "tp-watermain", need: "Water main and storm drain extension to the site", capability: "Water and sewer line construction", match: true, assumedScore: 0.89, difficulty: "hard" },
  { id: "tp-brownfield", need: "Brownfield soil remediation before construction", capability: "Environmental remediation and hazmat cleanup", match: true, assumedScore: 0.9, difficulty: "hard" },
  { id: "tp-cnc", need: "CNC machining of titanium brackets to print", capability: "Precision machine shop, 5-axis CNC milling", match: true, assumedScore: 0.91, difficulty: "hard" },
  { id: "tp-trenching", need: "Trenching and backfill for underground duct bank", capability: "Site preparation, trenching and excavation", match: true, assumedScore: 0.84, difficulty: "hard" },
  { id: "tp-ductwork", need: "Sheet metal ductwork for a mechanical upgrade", capability: "HVAC sheet metal fabrication and installation", match: true, assumedScore: 0.88, difficulty: "hard" },
  { id: "tp-chiller-plant", need: "Chiller plant replacement at a semiconductor fab", capability: "Industrial HVAC: chillers, cooling towers, plant piping", match: true, assumedScore: 0.87, difficulty: "hard" },

  // --- positives: a need naming several trades, met by a contractor covering one ----------------
  // The matcher already requires a trade overlap before scoring, so these ARE matches. They are the
  // likeliest pairs to fall under the floor: the canonical half of the composite only partly overlaps,
  // which measurably drags the score down (a two-trade demo signal scored 0.72 against a single-trade
  // contractor on synthetic vectors). If 0.78 is wrong, it will most likely be wrong here.
  { id: "tp-multi-cooling", need: "Substation pad and control house: medium-voltage switchgear plus a liquid cooling loop", capability: "Immersion and direct-to-chip cooling installation", match: true, assumedScore: 0.8, difficulty: "hard" },
  { id: "tp-multi-switchgear", need: "Substation pad and control house: medium-voltage switchgear plus a liquid cooling loop", capability: "High-voltage electrical contractor, substations and switchgear", match: true, assumedScore: 0.81, difficulty: "hard" },
  { id: "tp-multi-concrete", need: "Site preparation, concrete pads and structural steel for a data hall", capability: "Poured concrete foundations, footings and flatwork", match: true, assumedScore: 0.79, difficulty: "hard" },
  { id: "tn-multi-residential", need: "Site preparation, concrete pads and structural steel for a data hall", capability: "Residential driveway and patio concrete", match: false, assumedScore: 0.77, difficulty: "hard" },

  // --- negatives: same industry, wrong specialisation (the cases that decide the cutoff) --------
  { id: "tn-just-below", need: "Sparkies for a substation pad", capability: "Residential wiring and lighting", match: false, assumedScore: 0.7799, difficulty: "hard", note: "Just below the threshold: must drop." },
  { id: "tn-residential-hvac", need: "Data hall HVAC", capability: "Residential heat-pump installs", match: false, assumedScore: 0.74, difficulty: "hard", note: "Admitted by the old 0.65 floor." },
  { id: "tn-kitchen-exhaust", need: "Cleanroom environmental controls", capability: "Commercial kitchen exhaust hoods", match: false, assumedScore: 0.69, difficulty: "hard", note: "Admitted by the old 0.65 floor." },
  { id: "tn-ductwork", need: "CNC machining of titanium brackets", capability: "Sheet metal ductwork fabrication", match: false, assumedScore: 0.66, difficulty: "hard", note: "Admitted by the old 0.65 floor." },
  { id: "tn-spec-test-3", need: "Liquid Submersion Cooling", capability: "General Plumbing", match: false, assumedScore: 0.62, difficulty: "hard", note: "The generic term spec §10 test 3 must rank below." },
  { id: "tn-potable", need: "Coolant loop pipework for immersion tanks", capability: "Residential potable water plumbing and fixtures", match: false, assumedScore: 0.72, difficulty: "hard", note: "Same NAICS 238220 as liquid cooling; different work entirely." },
  { id: "tn-lowvolt", need: "Medium-voltage switchgear terminations", capability: "Low-voltage structured cabling and access control", match: false, assumedScore: 0.75, difficulty: "hard" },
  { id: "tn-residential-roof", need: "Re-roof a 200,000 sq ft distribution warehouse", capability: "Residential shingle roofing and gutter repair", match: false, assumedScore: 0.76, difficulty: "hard" },
  { id: "tn-decorative-paint", need: "Industrial coatings on structural steel", capability: "Interior decorative painting and wallpaper", match: false, assumedScore: 0.71, difficulty: "hard" },
  { id: "tn-driveway", need: "Trenching and backfill for underground duct bank", capability: "Residential driveway paving and sealcoating", match: false, assumedScore: 0.68, difficulty: "hard" },
  { id: "tn-hardscape", need: "Water main and storm drain extension to the site", capability: "Landscape irrigation and garden hardscaping", match: false, assumedScore: 0.65, difficulty: "hard" },
  { id: "tn-autobody", need: "On-site welding of structural connections", capability: "Automotive body shop welding and panel repair", match: false, assumedScore: 0.7, difficulty: "hard" },
  { id: "tn-tile", need: "Drywall and acoustic insulation for office fit-out", capability: "Floor tile setting and terrazzo", match: false, assumedScore: 0.73, difficulty: "hard" },
  { id: "tn-junkremoval", need: "Brownfield soil remediation before construction", capability: "Residential junk removal and dumpster rental", match: false, assumedScore: 0.6, difficulty: "hard" },
  { id: "tn-3dprint", need: "CNC machining of titanium brackets to print", capability: "Desktop 3D printing of plastic prototypes", match: false, assumedScore: 0.67, difficulty: "hard" },
  { id: "tn-poolconcrete", need: "Poured foundations and slab for a control house", capability: "Residential swimming pool construction", match: false, assumedScore: 0.7, difficulty: "hard" },
  { id: "tn-fireplace", need: "CMU block work for a substation control building", capability: "Fireplace and chimney masonry repair", match: false, assumedScore: 0.74, difficulty: "hard" },
  { id: "tn-generator-rental", need: "Transformer installation and medium-voltage terminations", capability: "Portable generator and light-tower rental", match: false, assumedScore: 0.69, difficulty: "hard" },
  { id: "tn-telecom", need: "Overhead transmission line reconductoring", capability: "Telecom aerial fibre splicing", match: false, assumedScore: 0.72, difficulty: "hard" },
  { id: "tn-moldremoval", need: "Asbestos abatement before demolition", capability: "Residential mould inspection and odour treatment", match: false, assumedScore: 0.73, difficulty: "hard" },

  // --- negatives: unrelated work (sanity, not decisive) -----------------------------------------
  { id: "tn-landscape", need: "Grading for a data hall pad", capability: "Landscape garden design", match: false, assumedScore: 0.41, difficulty: "easy" },
  { id: "tn-catering", need: "Liquid-cooled GPU hall with direct-to-chip CDUs", capability: "Corporate catering and event staffing", match: false, assumedScore: 0.3, difficulty: "easy" },
  { id: "tn-accounting", need: "Structural steel erection", capability: "Bookkeeping and payroll services", match: false, assumedScore: 0.28, difficulty: "easy" },
  { id: "tn-webdesign", need: "Water main and storm drain extension to the site", capability: "Web design and digital marketing agency", match: false, assumedScore: 0.25, difficulty: "easy" },
];
