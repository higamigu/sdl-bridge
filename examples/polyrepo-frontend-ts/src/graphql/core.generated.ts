export type Maybe<T> = T | null;
export type InputMaybe<T> = Maybe<T>;
/** All built-in and custom scalars, mapped to their actual values */
export type Scalars = {
  ID: { input: string; output: string; }
  String: { input: string; output: string; }
  Boolean: { input: boolean; output: boolean; }
  Int: { input: number; output: number; }
  Float: { input: number; output: number; }
};

export type Product = {
  __typename?: 'Product';
  id: Scalars['ID']['output'];
  name: Scalars['String']['output'];
  priceCents: Scalars['Int']['output'];
};

export type Query = {
  __typename?: 'Query';
  greeting: Scalars['String']['output'];
  product: Product;
};


export type QueryProductArgs = {
  id: Scalars['ID']['input'];
};

/** Internal type. DO NOT USE DIRECTLY. */
type Exact<T extends { [key: string]: unknown }> = { [K in keyof T]: T[K] };
/** Internal type. DO NOT USE DIRECTLY. */
export type Incremental<T> = T | { [P in keyof T]?: P extends ' $fragmentName' | '__typename' ? T[P] : never };
export type ProductCardFieldsFragment = { id: string, name: string };

export type GreetingQueryQueryVariables = Exact<{ [key: string]: never; }>;


export type GreetingQueryQuery = { greeting: string };

export type ProductQueryQueryVariables = Exact<{
  id: string | number;
}>;


export type ProductQueryQuery = { product: { priceCents: number, id: string, name: string } };
