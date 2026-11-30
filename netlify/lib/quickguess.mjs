// Last-resort calorie guess used when no AI model answers in time, so the app always gets an answer.
// Typical UK portions. [keywords, name, portion, grams, kcal, protein, carbs, fat]
const T = [
  [["toast"], "Toast", "1 slice", 36, 95, 3.5, 17, 1],
  [["bread", "slice"], "Bread", "1 slice", 36, 90, 3.5, 16, 1],
  [["butter"], "Butter", "1 tsp", 7, 50, 0, 0, 5.6],
  [["egg"], "Egg", "1 large egg", 58, 85, 7.5, 0.5, 6],
  [["bacon"], "Bacon", "1 rasher", 25, 75, 6, 0, 5.5],
  [["sausage"], "Sausage", "1 sausage", 50, 140, 6.5, 5, 10.5],
  [["beans"], "Baked beans", "half a tin", 200, 160, 9.5, 26, 0.5],
  [["porridge", "oats"], "Porridge", "1 bowl", 250, 230, 8, 35, 6],
  [["weetabix", "shredded wheat"], "Weetabix", "1 biscuit", 19, 68, 2.3, 13, 0.4],
  [["cereal", "cornflakes", "granola", "muesli"], "Cereal with milk", "1 bowl", 160, 190, 7, 32, 3],
  [["yoghurt", "yogurt"], "Yoghurt", "1 pot", 150, 130, 8, 15, 4],
  [["banana"], "Banana", "1 medium", 120, 105, 1.3, 27, 0.4],
  [["apple"], "Apple", "1 medium", 150, 80, 0.4, 21, 0.2],
  [["orange"], "Orange", "1 medium", 140, 65, 1.2, 15, 0.2],
  [["grapes"], "Grapes", "a handful", 80, 55, 0.5, 14, 0.1],
  [["crisps"], "Crisps", "1 bag", 25, 130, 1.5, 13, 8],
  [["chocolate bar", "chocolate", "mars", "snickers", "twix", "kitkat", "dairy milk"], "Chocolate bar", "1 bar", 45, 230, 3, 27, 12],
  [["biscuit", "digestive", "hobnob"], "Biscuit", "1 biscuit", 15, 70, 1, 9.5, 3],
  [["cake"], "Cake", "1 slice", 80, 320, 4, 42, 15],
  [["croissant"], "Croissant", "1 croissant", 60, 250, 5, 26, 14],
  [["muffin"], "Muffin", "1 muffin", 110, 420, 6, 52, 20],
  [["sandwich", "wrap", "sub", "baguette"], "Sandwich", "1 sandwich", 200, 450, 22, 45, 18],
  [["burger"], "Burger", "1 burger", 220, 550, 28, 40, 30],
  [["pizza"], "Pizza", "half a 12-inch pizza", 300, 800, 34, 90, 32],
  [["kebab"], "Kebab", "1 kebab", 400, 900, 45, 70, 48],
  [["fish and chips", "fish & chips"], "Fish and chips", "1 portion", 500, 1000, 40, 100, 48],
  [["chips", "fries"], "Chips", "1 portion", 165, 400, 5, 52, 18],
  [["jacket potato", "baked potato"], "Jacket potato", "1 medium", 250, 230, 6, 50, 0.5],
  [["mash", "mashed"], "Mashed potato", "1 serving", 200, 210, 4, 30, 8],
  [["roast potato"], "Roast potatoes", "4 pieces", 200, 300, 5, 42, 12],
  [["potato"], "Potatoes", "1 serving", 200, 160, 4, 34, 0.3],
  [["rice"], "Rice", "1 serving", 180, 235, 4.5, 51, 0.6],
  [["pasta", "spaghetti", "penne", "noodles"], "Pasta", "1 serving", 220, 340, 12, 68, 2],
  [["bolognese"], "Spaghetti bolognese", "1 plate", 450, 650, 33, 75, 22],
  [["lasagne", "lasagna"], "Lasagne", "1 portion", 400, 600, 30, 45, 32],
  [["naan"], "Naan bread", "1 naan", 130, 360, 10, 60, 8],
  [["meal deal"], "Meal deal (sandwich, crisps, drink)", "1 meal deal", 500, 700, 25, 85, 28],
  [["chicken curry", "curry", "tikka", "korma", "masala"], "Chicken curry", "1 portion", 350, 500, 35, 15, 32],
  [["chilli", "chili"], "Chilli con carne", "1 portion", 350, 380, 28, 25, 17],
  [["stir fry", "stir-fry"], "Stir fry", "1 portion", 350, 400, 25, 40, 14],
  [["roast dinner", "sunday roast", "roast"], "Roast dinner", "1 plate", 600, 800, 45, 70, 35],
  [["chicken breast", "chicken"], "Chicken", "1 breast", 150, 250, 45, 0, 6],
  [["steak"], "Steak", "1 steak", 225, 500, 55, 0, 30],
  [["beef", "mince"], "Beef mince", "125 g", 125, 280, 26, 0, 19],
  [["salmon"], "Salmon", "1 fillet", 130, 270, 27, 0, 17],
  [["tuna"], "Tuna", "1 small tin", 110, 115, 26, 0, 1],
  [["fish"], "White fish", "1 fillet", 140, 140, 30, 0, 1.5],
  [["prawn", "shrimp"], "Prawns", "1 serving", 100, 75, 17, 0, 1],
  [["ham"], "Ham", "2 slices", 40, 45, 7.5, 0.5, 1.5],
  [["cheese"], "Cheese", "1 slice / 30 g", 30, 125, 7.5, 0, 10.5],
  [["avocado"], "Avocado", "half", 70, 115, 1.5, 1.5, 11],
  [["salad"], "Side salad", "1 bowl", 100, 25, 1.5, 4, 0.3],
  [["veg", "vegetables", "broccoli", "carrot", "peas", "green beans"], "Vegetables", "1 serving", 80, 35, 2.5, 5, 0.4],
  [["soup"], "Soup", "1 bowl", 300, 180, 6, 22, 7],
  [["gravy"], "Gravy", "1 serving", 50, 25, 0.5, 4, 1],
  [["ketchup", "brown sauce", "bbq sauce"], "Sauce", "1 tbsp", 15, 17, 0.2, 4, 0],
  [["mayo", "mayonnaise"], "Mayonnaise", "1 tbsp", 15, 100, 0.2, 0.2, 11],
  [["oil"], "Oil", "1 tbsp", 14, 120, 0, 0, 14],
  [["peanut butter"], "Peanut butter", "1 tbsp", 16, 95, 4, 2.5, 8],
  [["protein shake", "whey", "shake"], "Protein shake", "1 scoop with water", 30, 120, 24, 3, 1.5],
  [["protein bar"], "Protein bar", "1 bar", 60, 220, 20, 20, 8],
  [["milk"], "Milk", "1 glass", 250, 125, 8.5, 12, 4.5],
  [["latte", "cappuccino", "flat white"], "Milky coffee", "1 regular", 300, 140, 8, 12, 6],
  [["coffee", "tea"], "Tea or coffee with milk", "1 mug", 250, 20, 1, 2, 0.8],
  [["coke", "cola", "fizzy", "lemonade", "pepsi", "fanta"], "Fizzy drink", "1 can", 330, 140, 0, 35, 0],
  [["juice"], "Fruit juice", "1 glass", 200, 90, 1, 20, 0],
  [["beer", "lager", "pint"], "Beer", "1 pint", 568, 230, 2, 18, 0],
  [["wine"], "Wine", "1 medium glass", 175, 160, 0, 5, 0],
  [["gin", "vodka", "whisky", "rum"], "Spirit and mixer", "1 single with mixer", 250, 110, 0, 10, 0],
  [["ice cream"], "Ice cream", "2 scoops", 100, 200, 3.5, 24, 10],
];
const hitPortionIsHalf = (p) => /pizza/.test(p);
const WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, half: 0.5, couple: 2, few: 3 };

export function quickGuess(text) {
  const parts = String(text || "").toLowerCase()
    .split(/,|;|\+|&|\band\b|\bwith\b|\bplus\b|\bon\b|\n/).map((s) => s.trim()).filter(Boolean).slice(0, 12);
  const items = [];
  for (const p of parts) {
    let hit = null, hitLen = 0;
    for (const row of T) for (const k of row[0]) if (p.includes(k) && k.length > hitLen) { hit = row; hitLen = k.length; }
    const g = /(\d+(?:\.\d+)?)\s*(g|grams?|ml)\b/.exec(p);
    const n = /^(\d+(?:\.\d+)?)\b/.exec(p);
    const w = /^(a|an|one|two|three|four|five|six|half|couple|few)\b/.exec(p);
    let mult = n && !g ? +n[1] : w ? WORDS[w[1]] : 1;
    if (w && w[1] === "half" && hitPortionIsHalf(p)) mult = 1;
    if (!(mult > 0 && mult <= 20)) mult = 1;
    const name = p.replace(/^(\d+(\.\d+)?|a|an|one|two|three|four|five|six|half|couple|few)\s+(of\s+)?/, "").slice(0, 60) || "Food";
    if (hit) {
      const [, nm, portion, grams, kcal, pr, c, f] = hit;
      const m = g ? +g[1] / grams : mult;
      items.push({ name: nm, portion: g ? `${g[1]} ${g[2].startsWith("m") ? "ml" : "g"}` : (m === 1 ? portion : `${m} × ${portion}`), grams: Math.round(grams * m),
        kcal: Math.round(kcal * m), protein: +(pr * m).toFixed(1), carbs: +(c * m).toFixed(1), fat: +(f * m).toFixed(1) });
    } else {
      const m = g ? +g[1] / 200 : mult;
      items.push({ name: name.charAt(0).toUpperCase() + name.slice(1), portion: g ? `${g[1]} g` : "1 portion", grams: Math.round(200 * m),
        kcal: Math.round(300 * m), protein: +(12 * m).toFixed(1), carbs: +(35 * m).toFixed(1), fat: +(12 * m).toFixed(1) });
    }
  }
  if (!items.length) items.push({ name: "Meal", portion: "1 portion", grams: 350, kcal: 500, protein: 25, carbs: 55, fat: 20 });
  return { items, note: "Quick guess: the AI was busy, so these are typical values. Check and adjust them before adding.", guess: true };
}
