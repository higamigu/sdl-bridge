import { gql } from "graphql-tag";

import type { ProductCardFieldsFragment } from "../../graphql/core.generated.js";

export const PRODUCT_QUERY = gql`
  query ProductQuery($id: ID!) {
    product(id: $id) {
      ...ProductCardFields
      priceCents
    }
  }
`;

// The generated helper keeps operation types checked in real applications.
export type ProductQueryResult = {
  product: ProductCardFieldsFragment & { priceCents: number };
};
