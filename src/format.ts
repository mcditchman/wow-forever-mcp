// Shrink Blizzard responses into compact, LLM-friendly shapes.

/** Recursively drop _links / href-only refs / key wrappers / colors. */
export function clean(value: any): any {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "href") return undefined; // sub-resource link
    const out: Record<string, any> = {};
    for (const k of keys) {
      if (k === "_links" || k === "color" || k === "rgba" || k === "name_search") continue;
      if (k === "key" && value[k] && typeof value[k] === "object" && "href" in value[k]) continue;
      const v = clean(value[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return value;
}

const n = (x: any) => x?.name ?? x?.type;

export function iso(ms?: number) {
  return ms ? new Date(ms).toISOString() : undefined;
}

/** "1g 2s 3c"; negative amounts (losses) get a leading "-": -2500 is "-0g 25s 0c". */
export function money(copper?: number) {
  if (copper == null) return undefined;
  const abs = Math.abs(copper);
  const g = Math.floor(abs / 10000);
  const s = Math.floor((abs % 10000) / 100);
  const c = abs % 100;
  return `${copper < 0 ? "-" : ""}${g}g ${s}s ${c}c`;
}

export function profile(p: any) {
  return {
    name: p.name,
    surname: p.surname,
    slug: `${p.name}-${p.surname}`.toLowerCase(),
    level: p.level,
    experience: p.experience,
    race: n(p.race),
    class: n(p.character_class),
    gender: n(p.gender),
    faction: n(p.faction),
    ruleset: p.ruleset ? { name: p.ruleset.name, id: p.ruleset.id } : undefined,
    guild: p.guild ? { name: p.guild.name, slug: p.guild.slug } : undefined,
    average_item_level: p.average_item_level,
    equipped_item_level: p.equipped_item_level,
    achievement_points: p.achievement_points,
    active_title: p.active_title?.display_string,
    last_login: iso(p.last_login_timestamp),
  };
}

/** One compact gear line, "Slot: Name (ilvl N, Quality)"; the slot, item level or quality is left out when unknown. */
export function gearLine(item: any, ilvl?: number): string {
  const extras = [ilvl !== undefined ? `ilvl ${ilvl}` : undefined, item.quality?.name].filter(Boolean);
  return `${item.slot?.name ? `${item.slot.name}: ` : ""}${item.name}${extras.length ? ` (${extras.join(", ")})` : ""}`;
}

export function equipmentItem(i: any) {
  return {
    slot: i.slot?.name,
    name: i.name,
    item_id: i.item?.id,
    item_level: i.level?.value,
    quality: n(i.quality),
    type: [i.item_subclass?.name, i.inventory_type?.name].filter(Boolean).join(" "),
    armor: i.armor?.value,
    weapon: i.weapon
      ? {
          damage: i.weapon.damage?.display_string,
          speed: i.weapon.attack_speed?.value / 1000,
          dps: Math.round((i.weapon.dps?.value ?? 0) * 10) / 10,
        }
      : undefined,
    stats: i.stats?.map((s: any) => s.display?.display_string ?? `${s.value} ${n(s.type)}`),
    effects: i.spells?.map((s: any) => s.description),
    enchantments: i.enchantments?.map((e: any) => e.display_string),
    sockets: i.sockets?.map((s: any) => s.display_string ?? n(s.socket_type)),
    set: i.set?.display_string,
    durability: i.durability?.display_string,
    required_level: i.requirements?.level?.value,
    binding: n(i.binding),
  };
}

export function equipment(e: any) {
  const items = (e.equipped_items ?? []).map(equipmentItem);
  const lowDurability = (e.equipped_items ?? [])
    .filter((i: any) => i.durability && i.durability.value / (parseInt(i.durability.display_string?.split("/")[1]) || 1) < 0.25)
    .map((i: any) => i.name);
  return { items, low_durability: lowDurability.length ? lowDurability : undefined };
}

export function talents(s: any) {
  return (s.specialization_groups ?? []).map((g: any) => ({
    is_active: g.is_active,
    trees: (g.specializations ?? []).map((t: any) => ({
      tree: t.specialization_name ?? n(t.specialization),
      spent_points: t.spent_points,
      talents: (t.talents ?? []).map((x: any) => ({
        name: n(x.talent) ?? x.spell_tooltip?.spell?.name,
        rank: x.talent_rank,
        description: x.spell_tooltip?.description,
      })),
    })),
  }));
}

export function talentSummary(s: any) {
  const active = (s.specialization_groups ?? []).find((g: any) => g.is_active) ?? s.specialization_groups?.[0];
  return (active?.specializations ?? [])
    .map((t: any) => `${t.specialization_name ?? n(t.specialization)} ${t.spent_points}`)
    .join(" / ");
}

const pct = (x: any) => (x?.value != null ? Math.round(x.value * 100) / 100 : undefined);
const eff = (x: any) => x?.effective;

export function stats(s: any) {
  const out: Record<string, any> = {
    health: s.health,
    power: s.power,
    power_type: n(s.power_type),
    strength: eff(s.strength),
    agility: eff(s.agility),
    stamina: eff(s.stamina),
    intellect: eff(s.intellect),
    spirit: eff(s.spirit),
    armor: eff(s.armor),
    defense: eff(s.defense),
    attack_power: s.attack_power,
    ranged_attack_power: s.ranged_attack_power,
    spell_power: s.spell_power,
    spell_healing: s.spell_healing,
    melee_crit_pct: pct(s.melee_crit),
    ranged_crit_pct: pct(s.ranged_crit),
    spell_crit_pct: pct(s.spell_crit),
    melee_hit_pct: pct(s.melee_hit),
    spell_hit_pct: pct(s.spell_hit),
    dodge_pct: pct(s.dodge),
    parry_pct: pct(s.parry),
    block_pct: pct(s.block),
    mana_regen: s.mana_regen,
    mana_regen_combat: s.mana_regen_combat,
    main_hand: s.main_hand_dps
      ? { dps: Math.round(s.main_hand_dps * 10) / 10, speed: s.main_hand_speed, min: Math.round(s.main_hand_damage_min), max: Math.round(s.main_hand_damage_max) }
      : undefined,
    off_hand: s.off_hand_dps ? { dps: Math.round(s.off_hand_dps * 10) / 10, speed: s.off_hand_speed } : undefined,
    movement_speed_pct: s.movement_speed,
    resistances: Object.fromEntries(
      ["fire", "frost", "shadow", "nature", "arcane"].map((r) => [r, eff(s[`${r}_resistance`])]),
    ),
  };
  // Drop zeros / empties to keep it compact (except core numbers).
  for (const [k, v] of Object.entries(out)) if (v === 0 || v === undefined) delete out[k];
  return out;
}

export function professions(p: any, includeRecipes: boolean) {
  const map = (list: any[] = []) =>
    list.map((x: any) => ({
      profession: n(x.profession),
      tiers: (x.tiers ?? [{ skill_points: x.skill_points, max_skill_points: x.max_skill_points }]).map((t: any) => ({
        tier: n(t.tier),
        skill: `${t.skill_points}/${t.max_skill_points}`,
        recipe_count: t.known_recipes?.length,
        recipes: includeRecipes ? t.known_recipes?.map((r: any) => r.name) : undefined,
      })),
    }));
  return { primary: map(p.primaries), secondary: map(p.secondaries) };
}

export function reputations(r: any) {
  return (r.reputations ?? [])
    .map((x: any) => ({
      faction: n(x.faction),
      standing: x.standing?.name,
      progress: x.standing ? `${x.standing.value}/${x.standing.max}` : undefined,
      tier: x.standing?.tier,
      raw: x.standing?.raw,
    }))
    .sort((a: any, b: any) => (b.raw ?? 0) - (a.raw ?? 0));
}

export function achievements(a: any, recent: number) {
  return {
    total_completed: a.total_quantity,
    total_points: a.total_points,
    by_category: a.category_progress?.map((c: any) => ({ category: n(c.category), completed: c.quantity, points: c.points })),
    recent: a.recent_events?.slice(0, recent).map((e: any) => ({ name: n(e.achievement), id: e.achievement?.id, at: iso(e.timestamp) })),
    in_progress: a.achievements
      ?.filter((x: any) => !x.completed_timestamp && x.criteria && !x.criteria.is_completed)
      .slice(0, 25)
      .map((x: any) => ({
        name: n(x.achievement),
        id: x.id,
        progress: x.criteria?.child_criteria?.map((c: any) => c.amount).filter((v: any) => v != null),
      })),
  };
}

export function item(i: any) {
  const p = i.preview_item ?? {};
  return {
    id: i.id,
    name: i.name,
    quality: n(i.quality),
    item_level: i.level,
    required_level: i.required_level || p.requirements?.level?.value,
    class: n(i.item_class),
    subclass: n(i.item_subclass),
    slot: n(i.inventory_type),
    binding: n(p.binding),
    armor: p.armor?.value,
    weapon: p.weapon
      ? { damage: p.weapon.damage?.display_string, speed: p.weapon.attack_speed?.value / 1000, dps: Math.round((p.weapon.dps?.value ?? 0) * 10) / 10 }
      : undefined,
    stats: p.stats?.map((s: any) => s.display?.display_string),
    effects: p.spells?.map((s: any) => s.description),
    set: p.set?.display_string,
    allowed_classes: p.requirements?.playable_classes?.display_string,
    description: p.description,
    sell_price: money(i.sell_price),
    buy_price: i.purchase_price ? money(i.purchase_price) : undefined,
    stackable: i.is_stackable ? i.max_count || true : undefined,
  };
}

export function searchItem(r: any, locale: string) {
  const d = r.data ?? {};
  const loc = (x: any) => (x && typeof x === "object" ? x[locale] ?? x.en_US ?? Object.values(x)[0] : x);
  return {
    id: d.id,
    name: loc(d.name),
    quality: loc(d.quality?.name),
    item_level: d.level,
    required_level: d.required_level,
    class: loc(d.item_class?.name),
    subclass: loc(d.item_subclass?.name),
    slot: loc(d.inventory_type?.name),
  };
}

export function quest(q: any) {
  const r = q.rewards ?? {};
  const items = (list: any) => list?.items?.map((x: any) => ({ name: x.item?.name, id: x.item?.id, quantity: x.quantity }));
  return {
    id: q.id,
    title: q.title,
    zone: q.area ? { name: q.area.name, id: q.area.id } : undefined,
    category: q.category?.name,
    type: q.type?.name,
    description: q.description,
    requirements: Object.keys(q.requirements ?? {}).length ? clean(q.requirements) : undefined,
    rewards: {
      experience: r.experience,
      money: r.money?.value ? money(r.money.value) : undefined,
      items: items(r.items),
      choice_of_items: r.items?.choice_of_items ? items({ items: r.items.choice_of_items }) : undefined,
      reputations: r.reputations?.map((x: any) => ({ faction: x.reward?.name, value: x.value })),
      spell: r.spell ? n(r.spell) : undefined,
      title: r.title ? n(r.title) : undefined,
      other: clean(Object.fromEntries(Object.entries(r).filter(([k]) => !["experience", "money", "items", "reputations", "spell", "title"].includes(k)))),
    },
  };
}
