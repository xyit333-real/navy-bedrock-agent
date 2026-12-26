'use strict'
/**
 * Feature values in which Bedrock 1.26.70 (protocol 2259, Deep Freeze) differs
 * from the base table (features.js, 1.26.51).
 */
module.exports = {
  // animate, item_use_on_entity and item_release carry the hand (u8 'main_hand' | 'off_hand')
  actionPacketsHaveHand: true,
  // item stack request actions: slot 16 (craft_disc_press, formerly craft_reserved), non_implemented / results_deprecated
  // stay at legacy 19 / 20
  stackRequestHasCraftReserved: true
}
