import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { characterSlug, type BlizzardClient } from "../blizzard.js";
import type { SpellRow } from "../everlook.js";
import { parseReagents } from "../finders.js";

const RECIPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface SkillLevels {
  yellow: number;
  green: number;
  gray: number;
}
export interface Recipe {
  recipeId: number;
  name: string;
  craftedItemId?: number;
  craftedQty: number;
  reagents: { itemId: number; name: string; quantity: number }[];
  spellId?: number;
  skill?: SkillLevels;
  /** Set on a recipe the character doesn't know yet: how it would be learned, its price (copper) and learn level. */
  learn?: { via: "trainer" | "ah"; cost: number; at: number; itemId?: number };
}
export interface ProfessionState {
  professionId: number;
  name: string;
  skill: number;
  maxSkill: number;
  recipes: Recipe[];
  missingSkill: string[];
}

/**
 * The EverlookDB profession spell for a recipe: same name and profession (ignoring case) with skill levels.
 * When names collide, the one creating `craftedItemId` wins, else the lowest id.
 */
export function matchSpell(rows: SpellRow[], name: string, profession: string, craftedItemId?: number): SpellRow | undefined {
  const n = name.trim().toLowerCase();
  const p = profession.trim().toLowerCase();
  const hits = rows
    .filter((r) => r.yellow > 0 && String(r.name ?? "").toLowerCase() === n && String(r.skill ?? "").toLowerCase() === p)
    .sort((a, b) => a.id - b.id);
  return (craftedItemId !== undefined ? hits.find((r) => r.creates === craftedItemId) : undefined) ?? hits[0];
}

/** A recipe the character could learn: at a trainer (`trainerCost`) and/or from a recipe item (`recipeItemId`). */
export interface LearnableRecipe {
  recipe: Recipe;
  /** Learn level (EverlookDB's skillrank). */
  at: number;
  trainerCost?: number;
  recipeItemId?: number;
}

export interface SpellTable {
  table(name: "spells"): Promise<SpellRow[]>;
}

export class RecipeBook {
  private spells: Promise<SpellRow[]> | undefined;

  constructor(
    private api: Pick<BlizzardClient, "get">,
    private spellTable: SpellTable,
    private cacheDir: string,
  ) {}

  /** The spells table, loaded once per book; a failed load is retried by the next call. */
  private loadSpells(): Promise<SpellRow[]> {
    this.spells ??= this.spellTable.table("spells").catch((e) => {
      this.spells = undefined;
      throw e;
    });
    return this.spells;
  }

  private cachePath(recipeId: number): string {
    return join(this.cacheDir, "recipes", `${recipeId}.json`);
  }

  private readCache(recipeId: number): Recipe | undefined {
    const file = this.cachePath(recipeId);
    try {
      if (!existsSync(file) || Date.now() - statSync(file).mtimeMs >= RECIPE_TTL_MS) return undefined;
      return JSON.parse(readFileSync(file, "utf8")) as Recipe;
    } catch {
      return undefined;
    }
  }

  private writeCache(recipe: Recipe): void {
    try {
      mkdirSync(join(this.cacheDir, "recipes"), { recursive: true });
      writeFileSync(this.cachePath(recipe.recipeId), JSON.stringify(recipe));
    } catch {
      /* the cache is an optimisation */
    }
  }

  private async blizzardRecipe(recipeId: number, fallbackName: string): Promise<Recipe> {
    const r = await this.api.get(`/data/wow/recipe/${recipeId}`, "static");
    const name: string = (typeof r?.name === "string" ? r.name : r?.name?.en_US) ?? fallbackName;
    const recipe: Recipe = {
      recipeId,
      name,
      craftedItemId: typeof r?.crafted_item?.id === "number" ? r.crafted_item.id : undefined,
      craftedQty: Number(r?.crafted_quantity?.value ?? r?.crafted_quantity?.minimum ?? 1) || 1,
      reagents: (r?.reagents ?? [])
        .filter((x: any) => typeof x?.reagent?.id === "number")
        .map((x: any) => ({
          itemId: x.reagent.id as number,
          name: String(x.reagent.name ?? `item ${x.reagent.id}`),
          quantity: Number(x.quantity) || 1,
        })),
    };
    return recipe;
  }

  /** A recipe with skill levels; cached ones without levels (e.g. from before EverlookDB) are looked up again. */
  private async resolve(recipeId: number, fallbackName: string, profession: string): Promise<Recipe> {
    const cached = this.readCache(recipeId);
    if (cached?.skill) return cached;
    const spells = await this.loadSpells();
    const recipe = await this.blizzardRecipe(recipeId, fallbackName);
    const spell = matchSpell(spells, recipe.name, profession, recipe.craftedItemId);
    if (spell) {
      recipe.spellId = spell.id;
      recipe.skill = { yellow: spell.yellow, green: spell.green, gray: spell.gray };
    }
    this.writeCache(recipe);
    return recipe;
  }

  /**
   * Recipes of a profession the character doesn't know yet that could help between `skill` and `limitSkill`: with skill
   * levels, learnable at or below `limitSkill`, not gray at `skill`, without a cooldown, and taught by a trainer or a recipe item.
   * Ids are the negative spell id, so they never collide with Blizzard recipe ids. Sorted by learn level, then name.
   */
  async learnable(profession: string, known: Recipe[], skill: number, limitSkill: number): Promise<LearnableRecipe[]> {
    const p = profession.trim().toLowerCase();
    const knownSpells = new Set(known.map((r) => r.spellId).filter((x): x is number => x !== undefined));
    const knownNames = new Set(known.map((r) => r.name.toLowerCase()));
    const out: LearnableRecipe[] = [];
    for (const r of await this.loadSpells()) {
      if (!(r.yellow > 0) || String(r.skill ?? "").toLowerCase() !== p) continue;
      if (knownSpells.has(r.id) || knownNames.has(String(r.name ?? "").toLowerCase())) continue;
      if (r.skillrank > limitSkill || r.gray <= skill) continue;
      if ((r.cooldown_ms ?? 0) > 0) continue; // transmutes, mooncloth: can't be crafted over and over to level
      const trainer = String(r.source ?? "").includes("trainer");
      if (!trainer && !(r.recipe > 0)) continue;
      out.push({
        recipe: {
          recipeId: -r.id,
          name: r.name,
          spellId: r.id,
          craftedItemId: r.creates > 0 ? r.creates : undefined,
          craftedQty: r.yield > 0 ? r.yield : 1,
          reagents: parseReagents(r.reagent_ids, r.reagents),
          skill: { yellow: r.yellow, green: r.green, gray: r.gray },
        },
        at: r.skillrank,
        ...(trainer ? { trainerCost: r.train_cost ?? 0 } : {}),
        ...(r.recipe > 0 ? { recipeItemId: r.recipe } : {}),
      });
    }
    return out.sort((a, b) => a.at - b.at || a.recipe.name.localeCompare(b.recipe.name));
  }

  /** Known recipes with reagents and crafted item from Blizzard only (no skill levels); undefined if the profession is unknown. */
  async recipesOnly(character: { name: string; surname: string }, profession: string): Promise<Recipe[] | undefined> {
    const data = await this.api.get(`/profile/wow/character/${characterSlug(character.name, character.surname)}/professions`, "profile");
    const all: any[] = [...(data?.primaries ?? []), ...(data?.secondaries ?? [])];
    const want = profession.trim().toLowerCase();
    const entry = all.find((p) => String(p?.profession?.name ?? "").toLowerCase() === want);
    if (!entry) return undefined;
    const tier = (entry.tiers ?? []).find((t: any) => Array.isArray(t?.known_recipes) && t.known_recipes.length) ?? entry.tiers?.[0];
    const out: Recipe[] = [];
    for (const k of (tier?.known_recipes ?? []) as { id: number; name: string }[]) {
      out.push(this.readCache(k.id) ?? (await this.blizzardRecipe(k.id, k.name)));
    }
    return out;
  }

  /**
   * Every known recipe of every profession and tier, with reagents and crafted item (from the cache, else Blizzard; no
   * skill levels). It never writes the cache, so a later profession() still looks up skill levels.
   */
  async allKnown(character: { name: string; surname: string }): Promise<Recipe[]> {
    const data = await this.api.get(`/profile/wow/character/${characterSlug(character.name, character.surname)}/professions`, "profile");
    const out: Recipe[] = [];
    const seen = new Set<number>();
    for (const p of [...(data?.primaries ?? []), ...(data?.secondaries ?? [])]) {
      for (const tier of p?.tiers ?? []) {
        for (const k of (tier?.known_recipes ?? []) as { id: number; name: string }[]) {
          if (typeof k?.id !== "number" || seen.has(k.id)) continue;
          seen.add(k.id);
          out.push(this.readCache(k.id) ?? (await this.blizzardRecipe(k.id, k.name)));
        }
      }
    }
    return out;
  }

  async profession(
    character: { name: string; surname: string },
    profession: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<ProfessionState> {
    const data = await this.api.get(`/profile/wow/character/${characterSlug(character.name, character.surname)}/professions`, "profile");
    const all: any[] = [...(data?.primaries ?? []), ...(data?.secondaries ?? [])];
    const want = profession.trim().toLowerCase();
    const entry = all.find((p) => String(p?.profession?.name ?? "").toLowerCase() === want);
    if (!entry) {
      const known = all.map((p) => p?.profession?.name).filter(Boolean).join(", ");
      throw new Error(`${character.name} ${character.surname} doesn't know ${profession}. Known: ${known}`);
    }
    const tier = (entry.tiers ?? []).find((t: any) => Array.isArray(t?.known_recipes) && t.known_recipes.length) ?? entry.tiers?.[0];
    const known: { id: number; name: string }[] = tier?.known_recipes ?? [];

    const recipes: Recipe[] = [];
    const missingSkill: string[] = [];
    for (const k of known) {
      const recipe = await this.resolve(k.id, k.name, entry.profession.name);
      recipes.push(recipe);
      if (!recipe.skill) missingSkill.push(recipe.name);
      onProgress?.(recipes.length, known.length);
    }
    return {
      professionId: entry.profession.id,
      name: entry.profession.name,
      skill: tier?.skill_points ?? 0,
      maxSkill: tier?.max_skill_points ?? 0,
      recipes,
      missingSkill,
    };
  }
}
