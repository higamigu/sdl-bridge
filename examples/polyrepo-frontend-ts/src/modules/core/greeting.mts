import { gql } from "graphql-tag";

// `.mts` is validated too; the lefthook glob below includes `.mts`/`.mjs`.
export const GREETING_QUERY = gql`
  query GreetingQuery {
    greeting
  }
`;
