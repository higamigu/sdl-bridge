<script setup lang="ts">
import { gql } from "graphql-tag";

const PRODUCT_CARD_FIELDS = gql`
  fragment ProductCardFields on Product {
    id
    name
  }
`;

defineProps<{
  product: { id: string; name: string };
}>();
</script>

<template>
  <article class="product-card">
    <h2>{{ product.name }}</h2>
    <p>{{ product.id }}</p>
  </article>
</template>
