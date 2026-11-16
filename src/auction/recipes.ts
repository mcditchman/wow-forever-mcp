import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { characterSlug, type BlizzardClient } from "../blizzard.js";
import { FanDbHttpError, type FanDb } from "../fandb.js";

const SITEMAP_INDEX = "https://zugzugdb.com/sitemap-index.xml";
const RECIPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SPELL_CANDIDATES = 3;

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
}
export interface ProfessionState {
  professionId: number;
  name: string;
  skill: number;
  maxSkill: number;
  recipes: Recipe[];
  missingSkill: string[];
}

/** Skill-up thresholds (yellow / green / gray) from a ZugZugDB spell page's text. */
export function parseSkillLevels(pageText: string): SkillLevels | undefined {
  const m =
    pageText.match(/Changed in Forever: skill levels (\d+) \/ (\d+) \/ (\d+)/) ?? pageText.match(/(\d+) \/ (\d+) \/ (\d+)/);
  if (!m) return undefined;
  const [yellow, green, gray] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!(yellow <= green && green <= gray)) return undefined;
  return { yellow, green, gray };
}

/** `<loc>https://zugzugdb.com/spell/<id>/<slug></loc>` lines to slug → ascending spell ids. */
export function parseSpellSitemap(xml: string): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const m of xml.matchAll(/<loc>\s*https:\/\/zugzugdb\.com\/spell\/(\d+)\/([^<\s/]+)\s*<\/loc>/g)) {
    const list = out.get(m[2]) ?? [];
    list.push(Number(m[1]));
    out.set(m[2], list);
  }
  for (const list of out.values()) list.sort((a, b) => a - b);
  return out;
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export class RecipeBook {
  private spells: Map<string, number[]> | undefined;
  private spellsLoading: Promise<Map<string, number[]>> | undefined;

  constructor(
    private api: Pick<BlizzardClient, "get">,
    private fanDb: Pick<FanDb, "page" | "sitemap">,
    private cacheDir: string,
    private backoffMs = 15_000,
  ) {}

  private loadSpells(): Promise<Map<string, number[]>> {
    if (this.spells) return Promise.resolve(this.spells);
    this.spellsLoading ??= (async () => {
      const index = await this.fanDb.sitemap(SITEMAP_INDEX);
      const urls = [...index.matchAll(/<loc>\s*(https:\/\/zugzugdb\.com\/sitemap-spell-\d+\.xml)\s*<\/loc>/g)].map((m) => m[1]);
      const all = new Map<string, number[]>();
      for (const u of urls) {
        for (const [slug, ids] of parseSpellSitemap(await this.fanDb.sitemap(u))) {
          all.set(slug, [...(all.get(slug) ?? []), ...ids].sort((a, b) => a - b));
        }
      }
      this.spells = all;
      return all;
    })().finally(() => {
      this.spellsLoading = undefined;
    });
    return this.spellsLoading;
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

  /** Spell page fetch that backs off and retries when ZugZugDB answers 429. */
  private async spellPage(id: number) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.fanDb.page("spell", id, 20000);
      } catch (e) {
        if (attempt >= 4 || !(e instanceof FanDbHttpError && e.status === 429)) throw e;
        await new Promise((r) => setTimeout(r, Math.max(this.backoffMs * 2 ** attempt, e.retryAfterMs ?? 0)));
      }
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

  private async resolve(recipeId: number, fallbackName: string): Promise<Recipe> {
    const cached = this.readCache(recipeId);
    if (cached) return cached;
    const recipe = await this.blizzardRecipe(recipeId, fallbackName);
    const name = recipe.name;

    const candidates = ((await this.loadSpells()).get(slugify(name)) ?? []).slice(0, MAX_SPELL_CANDIDATES);
    for (const id of candidates) {
      let page;
      try {
        page = await this.spellPage(id);
      } catch (e) {
        if (e instanceof FanDbHttpError && e.status === 404) continue;
        throw e;
      }
      const skill = parseSkillLevels(page.text);
      if (skill) {
        recipe.spellId = id;
        recipe.skill = skill;
        break;
      }
    }
    this.writeCache(recipe);
    return recipe;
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
      const recipe = await this.resolve(k.id, k.name);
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
