# Draft upstream issue for Flagsmith/flagsmith

> Not filed yet. Post at https://github.com/Flagsmith/flagsmith/issues/new after re-checking on the latest image, then link the issue in the README.

**Title:** `PATCH /environments/{key}/featurestates/{id}/` returns 200 but silently ignores `multivariate_feature_state_values`

**Version:** self-hosted `docker.flagsmith.com/flagsmith/flagsmith:latest` (dashboard v2.295.2), environment without v2 feature versioning.

**Steps**
1. Create a multivariate feature with one option at 10%.
2. `PATCH /api/v1/environments/{envKey}/featurestates/{id}/` with
   `{"multivariate_feature_state_values":[{"id":1,"multivariate_feature_option":1,"percentage_allocation":0}]}`
3. `GET` the same feature state.

**Expected:** allocation is 0, or a 400 explaining that PATCH can't change allocations.
**Actual:** 200 with body `{"feature":1,"enabled":true}`, and the allocation is still 10.

**Cause (from source):** `BaseFeatureStateViewSet.get_serializer_class()` returns `FeatureStateSerializerCreate`
(fields `feature`, `enabled`) for any action other than list/retrieve/update/create. `partial_update` delegates to `update()`,
but `self.action` is still `partial_update`, so unknown fields are dropped without an error. `PUT` works.

**Why it matters:** automation that reduces exposure (kill switches, automatic rollback) can believe it pulled a bad variant
when it did not. We hit this building an automatic-rollback controller and now verify every write by reading it back.

**Suggested fix:** map `partial_update` to `FeatureStateSerializerBasic`, or reject unknown fields with a 400.
