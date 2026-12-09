// SKUs are unique across all products. The controller looks them up first, but two
// simultaneous requests can both pass that check; this index settles it.
exports.up = async ({ context: queryInterface }) => {
    await queryInterface.addConstraint("products", {
        fields: ["sku"],
        type: "unique",
        name: "products_sku_unique"
    });
};

exports.down = async ({ context: queryInterface }) => {
    await queryInterface.removeConstraint("products", "products_sku_unique");
};
